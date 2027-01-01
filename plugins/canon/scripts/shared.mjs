// 各流程脚本共用：读流程给的值、写输出、问宿主（coda self）、git 与 gh、PR 核对、状态文件的原子写。
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, openSync, renameSync, writeFileSync } from 'node:fs';

export const fail = text => { console.error(text); process.exit(1); };
// 流程以 JSON 传来的值（对象，或一个节点的输出）；没有或读不出是 fallback。
export const json = (name, fallback = null) => { try { return JSON.parse(process.env[name] || 'null') ?? fallback; } catch { return fallback; } };
const output = (name, value) => {
  const end = randomUUID();
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${end}\n${value ?? ''}\n${end}\n`);
};
export const outputs = values => { for (const [name, value] of Object.entries(values)) output(name, value); };
export const summary = text => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`); };
export const settings = () => json('CODA_PLUGIN_SETTINGS', {});
export const short = sha => sha?.slice(0, 12) ?? '';
export const mergeMethod = () => ['squash', 'merge', 'rebase'].includes(settings()['canon.mergeMethod']) ? settings()['canon.mergeMethod'] : 'squash';

const command = (bin, args, env = process.env) => {
  const done = spawnSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env, maxBuffer: 64 * 1024 * 1024 });
  if (done.error) throw done.error;
  if (done.status !== 0) process.exit(done.status ?? 1);
  return done.stdout.trim();
};
export const tryGit = (...args) => { const done = spawnSync('git', args, { encoding: 'utf8' }); return done.status === 0 ? done.stdout.trim() : null; };

// 写状态：同目录临时文件落盘后改名，中断后要么是旧的、要么是新的。
export function saveAtomic(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value));
  const file = openSync(temporary, 'r');
  try { fsyncSync(file); } finally { closeSync(file); }
  renameSync(temporary, path);
}

// 插件模块（main.mjs）回答的；问不到时 trySelf 给 null，由调用方当作没能确认。
export const self = (name, input) => JSON.parse(command('coda', ['self', name, JSON.stringify(input)]));
export const trySelf = (name, input) => {
  const done = spawnSync('coda', ['self', name, JSON.stringify(input)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  try { return done.status === 0 ? JSON.parse(done.stdout) : null; } catch { return null; }
};
// 这次运行的意图、是不是机主确认过，与 /canon 角色名单（main.mjs 的 owner-context）。
export const ownerContext = () => self('owner-context', { thread: process.env.CODA_THREAD_ID ?? '', run: process.env.GITHUB_RUN_ID, start: process.env.CODA_RUN_START ?? '' });

// 流程自己开、自己管的 PR：动它的 gh 不带会话，「PR 观察」就不会另起 pull-request 运行来接管。
export const ownEnv = () => { const { CODA_THREAD_ID: _thread, ...env } = process.env; return env; };

// 合并目标分支：设置 canon.targetBranch，没填问 Git origin 的默认分支。
export function targetBranch() {
  const chosen = String(settings()['canon.targetBranch'] ?? '').trim();
  if (chosen) return chosen;
  const done = spawnSync('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { encoding: 'utf8' });
  return /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(done.stdout ?? '')?.[1]
    ?? fail(`读不到仓库默认分支：${done.error?.message || done.stderr?.trim() || 'origin 的 HEAD 没有指向分支'}`);
}

// 标准的 PR 地址 https://<主机>/<owner>/<repo>/pull/<编号>（主机小写），别的是 null。
export function parsePrUrl(url) {
  const at = /^https:\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/i.exec(url ?? '');
  if (!at || [at[2], at[3]].some(part => part === '.' || part === '..')) return null;
  const [, , owner, name, number] = at, host = at[1].toLowerCase();
  return { host, owner, name, number: Number(number), repo: `${host}/${owner}/${name}`, url: `https://${host}/${owner}/${name}/pull/${number}` };
}
// 实时 PR：gh pr view --json 没有合并队列字段，用 GraphQL 一次查全。owner、name 用 -f 原样传字符串，只有 number 用 -F 传整数；GH_REPO 让 gh 按仓库的 owner 选账号。
// baseTip 是目标分支此刻的提交；PR 自己的 baseRefOid 不行：目标分支前进后它停在旧提交上，PR 有新推送才更新。checks 是最新提交上全部检查合起来的状态，没有检查是空串。
const PR_QUERY = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { state number url baseRefName baseRef { target { oid } } headRefOid commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } mergeCommit { oid } mergeable mergeQueueEntry { id } autoMergeRequest { enabledAt } } } }';
export function viewPr(url) {
  const { host, owner, name, number, repo } = parsePrUrl(url) ?? fail(`不是标准的 GitHub PR 地址：${url}`);
  const pr = JSON.parse(command('gh', ['api', 'graphql', '--hostname', host, '-f', `query=${PR_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`,
    '--jq', '.data.repository.pullRequest'], { ...ownEnv(), GH_REPO: repo }));
  const [last] = pr.commits.nodes;
  return { ...pr, baseTip: pr.baseRef?.target?.oid ?? '', checks: last ? last.commit.statusCheckRollup?.state ?? '' : '读不到' };
}
// 合并已受理但还没合：进了合并队列，或开了自动合并。
export const queued = pr => pr.state === 'OPEN' && Boolean(pr.mergeQueueEntry || pr.autoMergeRequest);
// 实时 PR 与要的那一版（{ url, base, head }）不符之处：仓库、编号、目标分支名、提交。目标分支只是前进了不算不符，冲突另看 mergeable。
export function prDrift(pr, { url, base, head }) {
  const was = parsePrUrl(pr.url), want = parsePrUrl(url);
  return [was?.repo.toLowerCase() !== want.repo.toLowerCase() && `仓库 ${pr.url}`, pr.number !== want.number && `编号 ${pr.number}`,
    pr.baseRefName !== base && `目标分支 ${pr.baseRefName}（应为 ${base}）`, pr.headRefOid !== head && `提交 ${pr.headRefOid}（应为 ${head}）`].filter(Boolean);
}
// 已合并的 PR 就是要合的那一版，并有合并提交：不符之处，都对得上是空数组。
export const mergedDrift = (pr, expect) => [pr.state !== 'MERGED' && `状态 ${pr.state}`, ...prDrift(pr, expect), !pr.mergeCommit?.oid && '没有合并提交'].filter(Boolean);
// 跟着这个 PR 的进行中 pull-request 运行（被接管了）：写成链接，没有是空串。流程绝不替用户取消它们。
export const followers = (project, url) => self('pull-request-runs', { project, url: parsePrUrl(url).url }).runs.map(({ id }) => `coda://workflow-runs/${id}`).join('、');

export const clip = (value, max) => [...value].length <= max ? value : `${[...value].slice(0, max - 1).join('')}…`;
export const byOwner = answer => answer?.responder?.kind === 'user';

// 等 PR 的 GitHub 检查跑完（canon.bpmn「等 GitHub 检查」直接运行）；自动合并发起前再读一次（checksProblem）。
// 一项检查都没有时，能确认这个提交不会有检查就立刻通过；说不准（有相关工作流、或查询出错）就等 120 秒登记，仍没有才按没有 CI 通过。
// 只归 canon 自己维护：与 composer、review 的同名文件写法不同，不在 check-plugins.mjs 的逐字核对清单里。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fail, outputs, ownEnv, parsePrUrl, summary } from './shared.mjs';

const VERDICT = { pass: '通过', fail: '没通过', cancel: '取消了', skipping: '跳过', pending: '还在跑' };
const checkLine = check => `- ${check.name}：${VERDICT[check.bucket] ?? check.state}${check.description ? `，${check.description}` : ''}`;
// 不算通过的那些：只有通过与跳过算通过。
const unpassed = list => list.filter(check => !['pass', 'skipping'].includes(check.bucket));
const gh = (args, env = ownEnv()) => spawnSync('gh', args, { encoding: 'utf8', env, timeout: 20_000 });
// 现在的检查：gh 有没跑完的退出 8、有没通过的退出 1，输出照样是列表；一项都没有是 []，读不到是 null。
function read(url) {
  const done = gh(['pr', 'checks', url, '--json', 'name,state,bucket,description,link']);
  try { const list = JSON.parse(done.stdout); if (Array.isArray(list)) return list; } catch { /* 往下看是不是没有检查 */ }
  return /no checks reported/i.test(done.stderr ?? '') ? [] : null;
}

// 不等待：这个 PR 现在的检查为什么不算都通过，都通过（含一项都没有）是空串。
export function checksProblem(url) {
  const list = read(url);
  if (!list) return 'GitHub 检查读不到';
  const bad = unpassed(list);
  return bad.length ? `GitHub 检查变了：${bad.map(check => `${check.name} ${VERDICT[check.bucket] ?? check.state}`).join('、')}` : '';
}

// 确认这个 PR 不会有检查才是 true：提交上没有检查运行与外部状态，PR 分支与目标分支上都没有提到 pull_request 或 push 的工作流。
// 目标分支也要看：PR 的工作流取自两边合并后的内容，目标分支新加的 CI 也会跑。任何一步查不明白都是 false，照常等待。run 是 gh 的一次调用。
export function neverChecked(url, run = gh) {
  const pr = parsePrUrl(url);
  if (!pr) return false;
  const root = `repos/${pr.owner}/${pr.name}`, call = args => run(args, { ...ownEnv(), GH_REPO: pr.repo });
  const text = (...args) => { const done = call(args); if (done.status !== 0) throw new Error(done.stderr || '没有返回'); return done.stdout; };
  const api = (path, ...more) => ['api', '--hostname', pr.host, `${root}/${path}`, ...more];
  // 一个引用上的工作流文件。目录不在是 gh 的「Not Found (HTTP 404)」；引用不在等别的 404 说法不同，不当作没有。
  const workflows = ref => {
    const done = call(api(`contents/.github/workflows?ref=${encodeURIComponent(ref)}`));
    if (done.status !== 0) { if (/Not Found \(HTTP 404\)/.test(done.stderr ?? '')) return []; throw new Error(done.stderr || '没有返回'); }
    const list = JSON.parse(done.stdout);
    return Array.isArray(list) ? list.filter(({ name }) => /\.ya?ml$/i.test(name)) : [];
  };
  try {
    const { headRefOid: head, baseRefName: base } = JSON.parse(text('pr', 'view', url, '--json', 'headRefOid,baseRefName'));
    if (!head || !base || !['status', 'check-runs'].every(kind => text(...api(`commits/${head}/${kind}`, '--jq', '.total_count')).trim() === '0')) return false;
    return [head, base].every(ref => workflows(ref).every(({ path }) =>
      !/\b(pull_request|push)/.test(text(...api(`contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`, '-H', 'Accept: application/vnd.github.raw+json')))));
  } catch { return false; }
}

// 等到检查都有结论，返回列表；没有检查是 []，连续 5 次读不到是 null。
export async function waitForChecks(url, { every = 10_000, list: get = read, silent = neverChecked, sleep = delay } = {}) {
  let unread = 0, asked = false;
  for (let waited = 0; ; waited += every) {
    const list = get(url);
    unread = list ? 0 : unread + 1;
    if (unread >= 5) return null;
    if (list?.length ? !list.some(check => check.bucket === 'pending') : list && waited >= 12 * every) return list;
    // 第一次读到没有检查时问一次；之后只等登记。
    if (list && !list.length && !asked) { asked = true; if (silent(url)) return list; }
    await sleep(every);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const list = await waitForChecks(process.env.URL, { every: (Number(process.env.EVERY) || 10) * 1000 }) ?? fail('读不到 PR 的检查');
  const passed = !unpassed(list).length, lines = list.map(checkLine).join('\n');
  outputs({ passed, lines });
  summary(`## GitHub 检查：${!list.length ? '没有检查' : passed ? '都通过了' : '有没通过的'}\n${lines}`);
}

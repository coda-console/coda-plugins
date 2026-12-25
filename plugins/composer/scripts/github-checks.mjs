import { spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { gh, ownEnv } from './shared.mjs';

// 等待与不等待共用的读取：head 对不上就失败。
const readRollup = (query, pr, head) => {
  const snapshot = JSON.parse(query('pr', 'view', pr, '--json', 'headRefOid,statusCheckRollup'));
  if (snapshot.headRefOid !== head) throw new Error(`PR head 不一致：预期 ${head}，实际 ${snapshot.headRefOid}`);
  return snapshot.statusCheckRollup;
};

export async function waitForGitHubChecks(pr, head, { query = gh, sleep = setTimeout, watch = () => {
  const result = spawnSync('gh', ['pr', 'checks', pr, '--watch'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
} } = {}) {
  // 空 rollup 可能只是尚未登记；给 Actions 和外部 CI 同样的登记窗口。
  for (let elapsed = 0; ; elapsed += 10) {
    if (readRollup(query, pr, head).length) {
      const status = watch();
      readRollup(query, pr, head);
      return status;
    }
    if (elapsed === 120) {
      console.log(`提交 ${head} 连续 120 秒无 GitHub 检查，按无 CI 通过。`);
      return 0;
    }
    console.log(`提交 ${head} 尚无 GitHub 检查，等待登记（${elapsed}/120 秒）。`);
    await sleep(10_000);
  }
}

// 不等待的读取每次 gh 最多等 20 秒：平常一两秒就回，留得下网络出错时 gh 包装自己的两次重试；一个成员两次最多 40 秒，远小于步骤的 5、10 分钟。
const READ_SECONDS = 20;
// 清单里还没完成的一项：检查运行看 status，提交状态看 state。
const unfinished = ({ status, state }) => status ? status !== 'COMPLETED' : ['PENDING', 'EXPECTED'].includes(state);
// 已完成的一项算不算通过，口径同 gh pr checks：检查运行看 conclusion（跳过与中性也算），提交状态看 state；不认识的值和缺字段都不算。
const passed = ({ status, conclusion, state }) => status ? ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion) : state === 'SUCCESS';
// gh pr checks 明确说这个 PR 没有任何检查时的原话（退出码 1）。
const NO_CHECKS = /^no checks reported on the '.*' branch$/;
// 不等待：这个提交现在的 GitHub 检查为什么不算通过，通过是空串。提交已经过了上面的等待，不再给登记窗口；还在跑、读不到（含超时）都不算通过。
// 先跑 gh pr checks 再核对 head：期间换了 head、同一个 head 上新登记了还在跑的检查，都会被认出来。
export function githubChecksProblem(pr, head) {
  const run = (...args) => spawnSync('gh', args, { encoding: 'utf8', env: ownEnv(), timeout: READ_SECONDS * 1000 });
  const said = ({ error, stderr }) => error?.code === 'ETIMEDOUT' ? `超时，gh ${READ_SECONDS} 秒没有返回` : stderr?.trim().split('\n').at(-1) || 'gh 没有返回';
  const checks = run('pr', 'checks', pr);
  if (checks.error) return `读不到：${said(checks)}`;
  let rollup;
  try {
    rollup = readRollup((...args) => {
      const read = run(...args);
      if (read.status !== 0) throw new Error(said(read));
      return read.stdout;
    }, pr, head);
  } catch (error) { return `读不到：${error.message}`; }
  if (!rollup.length) return checks.status === 0 || NO_CHECKS.test(said(checks)) ? '' : `读不到：${said(checks)}`;
  if (rollup.some(unfinished)) return '现在不是全部通过：还有没跑完的';
  if (!rollup.every(passed)) return '现在不是全部通过';
  if (checks.status === 0) return '';
  // 有检查没通过时 gh 照样列出各项；一项都没列是命令本身失败。退出码 8 是没有失败、但还有没跑完的。
  return checks.stdout ? `现在不是全部通过${checks.status === 8 ? '：还有没跑完的' : ''}` : `读不到：${said(checks)}`;
}

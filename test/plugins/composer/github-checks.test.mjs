import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { githubChecksProblem, waitForGitHubChecks } from '../../../plugins/composer/scripts/github-checks.mjs';

for (const [name, snapshots, exit, waits] of [
  ['先空，随后出现并失败', [[], [], [{}]], 1, 2],
  ['没有 CI', Array(13).fill([]), 0, 12],
  ['检查通过', [[{}]], 0, 0],
]) test(name, async () => {
  let reads = 0, slept = 0, watched = 0;
  const result = await waitForGitHubChecks('pr', 'head', {
    query: (...args) => {
      assert.deepEqual(args, ['pr', 'view', 'pr', '--json', 'headRefOid,statusCheckRollup']);
      return JSON.stringify({ headRefOid: 'head', statusCheckRollup: snapshots[Math.min(reads++, snapshots.length - 1)] });
    },
    sleep: async ms => { assert.equal(ms, 10_000); slept++; },
    watch: () => { watched++; return exit; },
  });
  assert.equal(result, exit);
  assert.equal(slept, waits);
  assert.equal(watched, name === '没有 CI' ? 0 : 1);
});

for (const changedAt of [0, 1]) test(`head 在${changedAt ? '等待结束后' : '登记前'}变化时失败`, async () => {
  let reads = 0, watched = 0;
  await assert.rejects(waitForGitHubChecks('pr', 'head', {
    query: () => JSON.stringify({ headRefOid: reads++ === changedAt ? 'other' : 'head', statusCheckRollup: [{}] }),
    watch: () => { watched++; return 0; },
  }), /PR head 不一致/);
  assert.equal(watched, changedAt);
});

// 不等待的读取：gh pr checks 按 exit 退出，随后 gh pr view 给出 rollup。
function problemWith(t, exit, rollup) {
  const bin = mkdtempSync(join(tmpdir(), 'github-checks-')), { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; rmSync(bin, { recursive: true, force: true }); });
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
if (process.argv[3] === 'checks') { console.log('test'); process.exit(${exit}); }
console.log(${JSON.stringify(JSON.stringify({ headRefOid: 'head', statusCheckRollup: rollup }))});`);
  chmodSync(join(bin, 'gh'), 0o755);
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  return githubChecksProblem('pr', 'head');
}
const RUN = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }, STATUS = { __typename: 'StatusContext', state: 'SUCCESS' };
const RUNNING = '现在不是全部通过：还有没跑完的';
for (const [name, exit, rollup, problem] of [
  ['检查运行还在跑', 0, [RUN, STATUS, { ...RUN, status: 'IN_PROGRESS', conclusion: '' }], RUNNING],
  ['提交状态还在等待', 0, [RUN, STATUS, { ...STATUS, state: 'PENDING' }], RUNNING],
  ['都完成了', 0, [RUN, STATUS], ''],
  ['完成条目的结论不在这里判', 0, [{ ...RUN, conclusion: 'FAILURE' }, { ...STATUS, state: 'FAILURE' }], ''],
  ['退出码 1', 1, [RUN, STATUS], '现在不是全部通过'],
]) test(`gh pr checks 退出码 ${exit}，随后的清单里${name}：${problem || '通过'}`, t => assert.equal(problemWith(t, exit, rollup), problem));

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

// 不等待的读取：gh pr checks 按 exit 退出（给了 error 就只在 stderr 说这一句），随后 gh pr view 给出 rollup。
function problemWith(t, exit, rollup, error) {
  const bin = mkdtempSync(join(tmpdir(), 'github-checks-')), { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; rmSync(bin, { recursive: true, force: true }); });
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
if (process.argv[3] === 'checks') { ${error ? `console.error(${JSON.stringify(error)})` : "console.log('test')"}; process.exit(${exit}); }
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
  ['有完成但失败的检查', 0, [RUN, STATUS, { ...RUN, conclusion: 'FAILURE' }], '现在不是全部通过'],
  ['退出码 1', 1, [RUN, STATUS], '现在不是全部通过'],
]) test(`gh pr checks 退出码 ${exit}，随后的清单里${name}：${problem || '通过'}`, t => assert.equal(problemWith(t, exit, rollup), problem));

const FAILED = '现在不是全部通过';
for (const [name, entry, problem] of [
  ...['SUCCESS', 'NEUTRAL', 'SKIPPED'].map(conclusion => [`检查运行结论 ${conclusion}`, { ...RUN, conclusion }, '']),
  ...['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'NEW_VALUE'].map(conclusion => [`检查运行结论 ${conclusion}`, { ...RUN, conclusion }, FAILED]),
  ...['FAILURE', 'ERROR'].map(state => [`提交状态 ${state}`, { ...STATUS, state }, FAILED]),
  ['缺字段的条目', {}, FAILED],
]) test(`${name}：${problem || '通过'}`, t => assert.equal(problemWith(t, 0, [entry]), problem));

for (const [name, exit, error, problem] of [
  ['第一次明确没有检查', 1, "no checks reported on the 'work' branch", ''],
  ['第一次是别的失败', 1, 'HTTP 502: Bad Gateway', '读不到：HTTP 502: Bad Gateway'],
  ['第一次退出码 0', 0, undefined, ''],
]) test(`清单为空，${name}：${problem || '通过'}`, t => assert.equal(problemWith(t, exit, [], error), problem));

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { workflowProblem } from '@coda-console/protocol/workflow';
import { main, TIMEOUT_MS, waitRelease } from '../scripts/wait-release.mjs';
import { gitRepo } from './helpers/git-repo.mjs';

const manifest = (name, version, more = {}) => ({ name: `@coda-console/${name}`, version, publishConfig: { access: 'public' }, ...more });
const plugins = versions => Object.fromEntries(Object.entries(versions).map(([id, version]) => [`plugins/${id}/package.json`, manifest(id, version)]));
const integrity = spec => `sha512-${Buffer.from(spec).toString('base64')}`;
const run = (databaseId, headSha, conclusion = 'success', status = conclusion ? 'completed' : 'queued') => ({ databaseId, headSha, status, conclusion: conclusion ?? '' });

// 三个插件的仓：alpha、beta 在 commit 里升版本，gamma 是新加的，hidden 是 private。
function release(t) {
  const repo = gitRepo(t);
  const before = repo.commit({ ...plugins({ alpha: '1.0.0', beta: '0.1.0', delta: '2.0.0' }),
    'plugins/hidden/package.json': { name: 'hidden', version: '1.0.0', private: true } });
  const commit = repo.commit({ ...plugins({ alpha: '1.0.1', beta: '0.2.0', gamma: '0.1.0' }),
    'plugins/hidden/package.json': { name: 'hidden', version: '1.0.1', private: true } });
  return { repo, before, commit };
}

// 按轮次回答的 gh 与 npm：第 n 轮的运行列表取 rounds[n]（最后一项一直用），registry 里有哪些版本看 published(round)。
function world(t, { repo, rounds = [[]], published = () => [], npm, gh }) {
  let time = 0, round = -1;
  const calls = [], logs = [];
  const options = {
    cwd: repo.dir,
    now: () => time,
    sleep: async ms => { time += ms; },
    log: line => logs.push(line),
    run: (command, args, opts) => {
      if (command === 'git') return spawnSync(command, args, opts);
      calls.push([command, ...args]);
      if (command === 'gh') {
        round++;
        return gh?.(round) ?? { status: 0, stdout: JSON.stringify(rounds[Math.min(round, rounds.length - 1)]), stderr: '' };
      }
      const answer = npm?.(args, round);
      if (answer) return answer;
      const spec = args[1];
      return published(round).includes(spec) ? { status: 0, stdout: JSON.stringify(integrity(spec)), stderr: '' }
        : { status: 1, stdout: JSON.stringify({ error: { code: 'E404' } }), stderr: 'E404' };
    },
  };
  return { options, calls, logs, elapsed: () => time, rounds: () => round + 1 };
}

const ALL = ['@coda-console/alpha@1.0.1', '@coda-console/beta@0.2.0', '@coda-console/gamma@0.1.0'];

test('waits for every package the commit releases and reports receipts', async t => {
  const { repo, commit } = release(t);
  const w = world(t, { repo, rounds: [[run(7, commit, null)], [run(7, commit)]], published: round => round ? ALL : [] });
  const { outcome, receipts } = await waitRelease({ commit, ...w.options });
  assert.equal(outcome, 'published');
  assert.deepEqual(receipts, ALL.map(spec => {
    const at = spec.lastIndexOf('@');
    return { package: spec.slice(0, at), version: spec.slice(at + 1), integrity: integrity(spec), commit, sourceRun: 7 };
  }));
  assert.equal(w.rounds(), 2);
  const [gh] = w.calls;
  assert.deepEqual(gh.slice(0, 7), ['gh', 'run', 'list', '-R', 'coda-console/coda-plugins', '--workflow', 'publish.yml']);
});

test('a commit with no release is done without asking anyone', async t => {
  const { repo } = release(t);
  const commit = repo.commit({ 'README.md': 'docs only\n' });
  const w = world(t, { repo });
  assert.deepEqual(await waitRelease({ commit, ...w.options }), { outcome: 'published', receipts: [] });
  assert.deepEqual(w.calls, []);
});

test('named packages take the version at the commit; unknown and private names fail', async t => {
  const { repo, commit } = release(t);
  const w = world(t, { repo, rounds: [[run(3, commit)]], published: () => ['@coda-console/delta@2.0.0', '@coda-console/alpha@1.0.1'] });
  const { receipts } = await waitRelease({ commit, packages: ' @coda-console/delta, @coda-console/alpha @coda-console/delta', ...w.options });
  assert.deepEqual(receipts.map(receipt => [receipt.package, receipt.version]), [['@coda-console/delta', '2.0.0'], ['@coda-console/alpha', '1.0.1']]);
  await assert.rejects(waitRelease({ commit, packages: '@coda-console/alp', ...w.options }), /不在 .* 的包清单里/);
  await assert.rejects(waitRelease({ commit, packages: 'hidden', ...w.options }), /private/);
  await assert.rejects(waitRelease({ commit: commit.slice(0, 8), ...w.options }), /40 位/);
});

test('a queued later run covers the commit; older runs do not', async t => {
  const { repo, before, commit } = release(t);
  const later = repo.commit({ 'README.md': 'later\n' });
  const w = world(t, { repo, published: round => round >= 2 ? ALL : [],
    rounds: [[run(1, before)], [run(2, later, null), run(1, before)], [run(2, later), run(1, before)]] });
  const { receipts } = await waitRelease({ commit, ...w.options });
  assert.deepEqual([...new Set(receipts.map(receipt => receipt.sourceRun))], [2]);
  assert.equal(w.rounds(), 3);
});

test('a later commit fetched from origin counts as covering', async t => {
  const origin = gitRepo(t), repo = gitRepo(t);
  origin.commit(plugins({ alpha: '1.0.0' }));
  const commit = origin.commit(plugins({ alpha: '1.0.1' }));
  repo.git('remote', 'add', 'origin', origin.dir);
  repo.git('fetch', '--quiet', 'origin', 'main');
  repo.git('reset', '--quiet', '--hard', 'FETCH_HEAD');
  const later = origin.commit({ 'README.md': 'later\n' });
  const w = world(t, { repo, rounds: [[run(9, later)]], published: () => ['@coda-console/alpha@1.0.1'] });
  assert.equal((await waitRelease({ commit, ...w.options })).receipts[0].sourceRun, 9);
});

test('a failed run with nothing left to publish the version fails at once', async t => {
  const { repo, commit } = release(t);
  const failed = world(t, { repo, rounds: [[run(4, commit, 'failure')]] });
  await assert.rejects(waitRelease({ commit, ...failed.options }), /发布失败.*alpha@1\.0\.1.*runs\/4（failure）/);
  assert.equal(failed.elapsed(), 0);

  // 后续提交又改了版本：它的运行成功也不会再发 1.0.1。
  const later = repo.commit(plugins({ alpha: '1.0.2' }));
  const replaced = world(t, { repo, rounds: [[run(4, commit, 'cancelled'), run(5, later)]], published: () => ALL.slice(1) });
  await assert.rejects(waitRelease({ commit, ...replaced.options }), /发布失败.*alpha@1\.0\.1/);
  assert.equal(replaced.elapsed(), 0);
});

test('a failed run followed by a successful covering run succeeds', async t => {
  const { repo, commit } = release(t);
  const later = repo.commit({ 'README.md': 'later\n' });
  const w = world(t, { repo, rounds: [[run(4, commit, 'failure'), run(5, later, null)], [run(4, commit, 'failure'), run(5, later)]], published: round => round ? ALL : [] });
  assert.equal((await waitRelease({ commit, ...w.options })).receipts[0].sourceRun, 5);
});

test('registry lag keeps waiting; a version on npm without a successful run times out', async t => {
  const { repo, commit } = release(t);
  const lag = world(t, { repo, rounds: [[run(6, commit)]], published: round => round >= 3 ? ALL : [] });
  assert.equal((await waitRelease({ commit, ...lag.options })).outcome, 'published');
  assert.equal(lag.rounds(), 4);

  const partial = world(t, { repo, rounds: [[run(6, commit, 'failure')]], published: () => ALL });
  await assert.rejects(waitRelease({ commit, intervalMs: 1000, timeoutMs: 3000, ...partial.options }), /没等到.*alpha@1\.0\.1（npm 已有）/);
  assert.equal(partial.elapsed(), 3000);

  const silent = world(t, { repo });
  await assert.rejects(waitRelease({ commit, intervalMs: 1000, timeoutMs: 2000, ...silent.options }), /还没有覆盖它的运行/);
  assert.ok(TIMEOUT_MS < 15 * 60_000, 'the script gives up before the step is killed');
});

test('npm falls back to the public registry, and repeated failures stop the wait', async t => {
  const { repo, commit } = release(t);
  const flag = '--@coda-console:registry=https://registry.npmjs.org';
  const mirror = world(t, { repo, rounds: [[run(8, commit)]], published: () => ALL,
    npm: args => args.includes(flag) ? null : { status: 1, stdout: '', stderr: 'ECONNREFUSED' } });
  assert.equal((await waitRelease({ commit, ...mirror.options })).receipts.length, 3);
  assert.deepEqual(mirror.calls.filter(([command]) => command === 'npm')[1], ['npm', 'view', ALL[0], 'dist.integrity', '--json', flag]);

  const down = world(t, { repo, rounds: [[run(8, commit)]], npm: () => ({ status: 1, stdout: '{"error":{"code":"E500"}}', stderr: 'E500' }) });
  await assert.rejects(waitRelease({ commit, ...down.options }), /连续 5 次查不成.*E500/);

  const loggedOut = world(t, { repo, gh: () => ({ status: 4, stdout: '', stderr: 'gh auth login' }) });
  await assert.rejects(waitRelease({ commit, ...loggedOut.options }), /连续 5 次查不成.*gh auth login/);

  const flaky = world(t, { repo, rounds: [[run(8, commit)]], published: () => ALL, gh: round => round ? null : { status: 1, stdout: '', stderr: 'timeout' } });
  assert.equal((await waitRelease({ commit, ...flaky.options })).outcome, 'published');
});

test('main writes outcome and receipts to GITHUB_OUTPUT', async t => {
  const { repo, commit } = release(t);
  const w = world(t, { repo, rounds: [[run(2, commit)]], published: () => ALL });
  const output = join(repo.dir, 'output');
  await main({ WAIT_COMMIT: commit, WAIT_PACKAGES: '@coda-console/gamma', GITHUB_OUTPUT: output }, w.options);
  const [outcome, receipts] = readFileSync(output, 'utf8').trimEnd().split('\n');
  assert.equal(outcome, 'outcome=published');
  assert.deepEqual(JSON.parse(receipts.replace(/^receipts=/, '')),
    [{ package: '@coda-console/gamma', version: '0.1.0', integrity: integrity(ALL[2]), commit, sourceRun: 2 }]);
});

test('the workflow publishes outcome and receipts and joins no hook', async () => {
  const xml = readFileSync(new URL('../.coda/workflows/wait-release.bpmn', import.meta.url), 'utf8');
  assert.ok(!await workflowProblem(xml, 'wait-release'));
  assert.ok(!xml.includes('coda:join'));
  assert.match(xml, /coda:timeout="15"/);
  for (const name of ['outcome', 'receipts']) assert.ok(xml.includes(`<coda:output name="${name}" value="=wait.${name}" />`));
});

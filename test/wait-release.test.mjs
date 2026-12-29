import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workflowProblem } from '@coda-console/protocol/workflow';
import { main, runId, TIMEOUT_MS, waitRelease } from '../scripts/wait-release.mjs';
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

// 按轮次回答的 gh 与 npm：第 n 轮的运行列表取 rounds[n]（最后一项一直用），registry 里有哪些版本看 published(round)；
// 按提交补查（--commit）回 byCommit[sha]，不算一轮。
function world(t, { repo, rounds = [[]], published = () => [], npm, gh, byCommit = {} }) {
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
        const only = args.indexOf('--commit');
        if (only >= 0) return { status: 0, stdout: JSON.stringify(byCommit[args[only + 1]] ?? []), stderr: '' };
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
    return { package: spec.slice(0, at), version: spec.slice(at + 1), integrity: integrity(spec), commit, sourceRun: '7' };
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
  assert.deepEqual([...new Set(receipts.map(receipt => receipt.sourceRun))], ['2']);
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
  assert.equal((await waitRelease({ commit, ...w.options })).receipts[0].sourceRun, '9');
});

// 真实事故的样子：首个发布运行失败结束，九十多秒后才有人补触发出新运行。
test('a failed run keeps waiting until a rerun or a new run appears and publishes', async t => {
  const { repo, commit } = release(t);
  const failed = run(4, commit, 'failure');
  const w = world(t, { repo, published: round => round >= 3 ? ALL : [],
    rounds: [[failed], [failed], [run(5, commit, null), failed], [run(5, commit), failed]] });
  const { receipts } = await waitRelease({ commit, intervalMs: 1000, ...w.options });
  assert.deepEqual([...new Set(receipts.map(receipt => receipt.sourceRun))], ['5']);
  assert.equal(w.rounds(), 4);
  assert.equal(w.elapsed(), 3000);

  // 一直没有新运行：等到超时，错误里带上失败运行。
  const never = world(t, { repo, rounds: [[failed]] });
  await assert.rejects(waitRelease({ commit, intervalMs: 1000, timeoutMs: 3000, ...never.options }), /没等到.*alpha@1\.0\.1（npm 还没有）.*runs\/4（failure）/);
  assert.equal(never.elapsed(), 3000);
});

test('fails at once only when the version can no longer be published', async t => {
  const { repo, commit } = release(t);
  // 后续提交又改了版本：它的运行成功也不会再发 1.0.1。
  const bumped = repo.commit(plugins({ alpha: '1.0.2' }));
  const replaced = world(t, { repo, rounds: [[run(4, commit, 'cancelled'), run(5, bumped)]], published: () => ALL.slice(1) });
  await assert.rejects(waitRelease({ commit, ...replaced.options }), /发布失败.*alpha@1\.0\.1.*runs\/4（cancelled）/);
  assert.equal(replaced.elapsed(), 0);

  // 版本改了但那次运行还没成功：原来的运行仍可能重跑，继续等。
  const unsure = world(t, { repo, rounds: [[run(4, commit, 'failure'), run(5, bumped, 'failure')]] });
  await assert.rejects(waitRelease({ commit, intervalMs: 1000, timeoutMs: 1000, ...unsure.options }), /没等到/);

  for (const gone of [{ 'plugins/alpha/package.json': null }, { 'plugins/alpha/package.json': manifest('alpha', '1.0.2', { private: true }) }]) {
    const { repo: other, commit: released } = release(t);
    other.commit(gone);
    const removed = world(t, { repo: other, rounds: [[run(4, released, 'failure')]] });
    await assert.rejects(waitRelease({ commit: released, packages: '@coda-console/alpha', ...removed.options }), /发布失败.*alpha@1\.0\.1/);
    assert.equal(removed.elapsed(), 0);
  }
});

test('sourceRun is a run that carries the version, looked up by commit when it dropped off the list', async t => {
  const { repo, commit } = release(t);
  const bumped = repo.commit(plugins({ alpha: '1.0.2' }));
  const alpha = '@coda-console/alpha';
  const only = { repo, rounds: [[run(50, bumped)]], published: () => ALL };
  const found = world(t, { ...only, byCommit: { [commit]: [run(3, commit)] } });
  assert.equal((await waitRelease({ commit, packages: alpha, ...found.options })).receipts[0].sourceRun, '3');
  // 哪里都找不到带着 1.0.1 的成功运行：不拿升过版本的运行顶替。
  const none = world(t, { ...only, byCommit: { [commit]: [run(3, commit, 'failure')] } });
  await assert.rejects(waitRelease({ commit, packages: alpha, intervalMs: 1000, timeoutMs: 2000, ...none.options }), /没等到.*npm 已有/);
});

test('a commit that is not on main fails before asking anyone', async t => {
  const { repo, commit } = release(t);
  repo.git('checkout', '--quiet', '-b', 'candidate');
  // 没有升版本也不能当成「已发布」。
  const docs = repo.commit({ 'README.md': 'candidate\n' });
  const bumped = repo.commit(plugins({ alpha: '9.0.0' }));
  const w = world(t, { repo, published: () => ALL });
  for (const candidate of [docs, bumped]) await assert.rejects(waitRelease({ commit: candidate, ...w.options }), /尚未合入 main/);
  assert.deepEqual(w.calls, []);
  assert.equal((await waitRelease({ commit, packages: '@coda-console/delta', ...world(t, { repo, rounds: [[run(1, commit)]], published: () => ['@coda-console/delta@2.0.0'] }).options })).outcome, 'published');
});

test('main is the one on origin, fetched again, not the local branch', async t => {
  const origin = gitRepo(t), repo = gitRepo(t);
  origin.commit(plugins({ alpha: '1.0.0' }));
  repo.git('remote', 'add', 'origin', origin.dir);
  repo.git('fetch', '--quiet', 'origin', 'main');
  repo.git('reset', '--quiet', '--hard', 'origin/main');
  // 只在本地 main 上的提交不算合入。
  const local = repo.commit({ 'README.md': 'local only\n' });
  await assert.rejects(waitRelease({ commit: local, ...world(t, { repo }).options }), /尚未合入 main/);
  // origin 上别的分支也不算。
  origin.git('checkout', '--quiet', '-b', 'side');
  const side = origin.commit({ 'README.md': 'side\n' });
  await assert.rejects(waitRelease({ commit: side, ...world(t, { repo }).options }), /尚未合入 main/);
  // 本地记的 origin/main 落后：重新取了才认得。
  origin.git('checkout', '--quiet', 'main');
  const merged = origin.commit({ 'README.md': 'merged\n' });
  assert.deepEqual(await waitRelease({ commit: merged, ...world(t, { repo }).options }), { outcome: 'published', receipts: [] });
  repo.git('remote', 'set-url', 'origin', join(origin.dir, 'missing'));
  await assert.rejects(waitRelease({ commit: merged, ...world(t, { repo }).options }), /git fetch/);
});

test('a failed run followed by a successful covering run succeeds', async t => {
  const { repo, commit } = release(t);
  const later = repo.commit({ 'README.md': 'later\n' });
  const w = world(t, { repo, rounds: [[run(4, commit, 'failure'), run(5, later, null)], [run(4, commit, 'failure'), run(5, later)]], published: round => round ? ALL : [] });
  assert.equal((await waitRelease({ commit, ...w.options })).receipts[0].sourceRun, '5');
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
    [{ package: '@coda-console/gamma', version: '0.1.0', integrity: integrity(ALL[2]), commit, sourceRun: '2' }]);
});

test('the script still runs when it is started through a symlink', t => {
  const { repo } = release(t), link = join(repo.dir, 'linked.mjs');
  symlinkSync(fileURLToPath(new URL('../scripts/wait-release.mjs', import.meta.url)), link);
  const done = spawnSync(process.execPath, [link], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, WAIT_COMMIT: 'not-a-sha' } });
  assert.equal(done.status, 1);
  assert.match(done.stderr, /commit 须是 40 位小写提交号/);
});

test('importing the script does not run it, even when argv[1] is not a file', () => {
  const url = new URL('../scripts/wait-release.mjs', import.meta.url).href;
  for (const path of ['"/没有/这个文件.mjs"', 'undefined']) {
    const done = spawnSync(process.execPath, ['--input-type=module', '-e', `process.argv[1] = ${path}; const { main } = await import(${JSON.stringify(url)}); console.log(typeof main);`], { encoding: 'utf8' });
    assert.deepEqual([done.status, done.stdout], [0, 'function\n'], done.stderr);
  }
});

test('a run without a usable id never becomes a receipt', async t => {
  assert.deepEqual([7, '7', ' 7 '].map(databaseId => runId({ databaseId })), ['7', '7', '7']);
  for (const source of [undefined, null, {}, ...[undefined, null, 0, -1, 1.5, NaN, '', '  ', {}, true].map(databaseId => ({ databaseId }))]) assert.throws(() => runId(source), /没有有效的编号/);
  const { repo, commit } = release(t);
  for (const id of [undefined, null]) {
    const w = world(t, { repo, rounds: [[{ ...run(1, commit), databaseId: id }]], published: () => ALL });
    await assert.rejects(waitRelease({ commit, intervalMs: 1000, ...w.options }), /连续 5 次查不成.*没有有效的编号/);
  }
});

test('the workflow publishes outcome and receipts and joins no hook', async () => {
  const xml = readFileSync(new URL('../.coda/workflows/wait-release.bpmn', import.meta.url), 'utf8');
  assert.ok(!await workflowProblem(xml, 'wait-release'));
  assert.ok(!xml.includes('coda:join'));
  assert.match(xml, /coda:timeout="15"/);
  assert.match(xml, /\ngrep -q '\^outcome=' "\$GITHUB_OUTPUT"<\/script>/);
  for (const name of ['outcome', 'receipts']) assert.ok(xml.includes(`<coda:output name="${name}" value="=wait.${name}" />`));
});

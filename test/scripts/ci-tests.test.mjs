import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { ALONE, alone, changedTests, needs, pattern, rulesOnly, SLICES, shards, testGroups, testedByPR } from '../../scripts/ci-tests.mjs';
import { gitRepo } from '../helpers/git-repo.mjs';

test('空计划只接受本次合入的 PR 在同一棵合并树上跑完全量的结果', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.ok(ci.includes('tree=$(git rev-parse HEAD^{tree})'));
  assert.ok(ci.includes('name: ${{ github.ref }} · ${{ needs.prepare.outputs.tree }} · tests=${{ needs.tests.result }}'));
  const repo = { id: 1 }, pr = { merged_at: 'now', number: 42, merge_commit_sha: 'main',
    base: { ref: 'main', repo }, head: { sha: 'head', repo } };
  const run = { id: 7, head_sha: 'head', conclusion: 'success', run_attempt: 1 };
  const step = { name: 'refs/pull/42/merge · tree · tests=success', conclusion: 'success' };
  const check = { name: 'check', conclusion: 'success', steps: [step] };
  const responses = { 'commits/main/pulls': [pr],
    'actions/workflows/ci.yml/runs?event=pull_request&head_sha=head&per_page=1': { workflow_runs: [run] },
    'actions/runs/7/jobs': { jobs: [check] } };
  const tested = (tree = 'tree') => testedByPR('main', tree, path => responses[path]);
  assert.ok(tested());
  assert.ok(!tested('变更后的树'));
  for (const [object, key, value] of [
    [pr, 'merge_commit_sha', '旧合入'], [pr, 'number', 43], [run, 'conclusion', 'failure'], [run, 'run_attempt', 2],
    [check, 'conclusion', 'skipped'], [step, 'conclusion', 'failure'], [step, 'name', step.name.replace('success', 'skipped')],
    [check, 'steps', []], [responses, 'commits/main/pulls', []],
  ]) {
    const original = object[key];
    object[key] = value;
    assert.equal(tested(), false, key);
    object[key] = original;
  }
});

test('仅根开发规则的普通修改免分片，核对完整 PR 而非最后一个提交', t => {
  const { dir, commit } = gitRepo(t);
  const only = (base, head, changed_files = 1) => rulesOnly({ base: { sha: base }, head: { sha: head }, changed_files }, dir);
  const empty = commit(), base = commit({ 'AGENTS.md': '旧', '.coda/review.md': '旧' });
  const first = commit({ 'AGENTS.md': '新' }), both = commit({ '.coda/review.md': '新' });
  assert.ok(only(base, first));
  assert.ok(only(first, both));
  assert.ok(only(base, both, 2));
  assert.ok(!only(base, both, 1));
  assert.ok(!only(base, base, 0));
  assert.ok(!only(base, base));
  assert.ok(!only(empty, base, 2));
  assert.ok(!only(base, '0'.repeat(40)));
  const plugin = commit({ 'plugins/pi/AGENTS.md': '其他规则' });
  assert.ok(!only(both, plugin));
  assert.ok(!only(both, commit({ 'AGENTS.md': '再改' }), 2));
});

test('增删、改名、模式变化、符号链接和任一端为二进制都跑分片', t => {
  const { dir, commit } = gitRepo(t);
  let base = commit({ 'AGENTS.md': '规则' });
  const full = files => {
    const head = commit(files);
    assert.equal(rulesOnly({ base: { sha: base }, head: { sha: head }, changed_files: 1 }, dir), false);
    base = head;
  };
  full({ 'AGENTS.md': null, '.coda/review.md': '规则' });
  full({ '.coda/review.md': '规则\0' });
  full({ '.coda/review.md': '文本' });
  const file = join(dir, '.coda/review.md');
  chmodSync(file, 0o755);
  full();
  rmSync(file);
  symlinkSync('../README.md', file);
  full();
  full({ '.coda/review.md': null });
});

test('npm test 默认按改动筛选，全量显式运行，CI 分组不重不漏地保留全部测试', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(scripts.test, 'node scripts/ci-tests.mjs --local');
  assert.equal(scripts['test:all'], 'node scripts/ci-tests.mjs --all');
  assert.equal(pattern, 'test/**/*.test.mjs');
  const groups = testGroups();
  const files = Object.values(groups).flat();
  assert.deepEqual(files.sort(), globSync(pattern).sort());
  assert.ok(files.includes('test/scripts/check-plugin-runtime-sealed.test.mjs'));
  assert.ok(groups.agents.includes('test/plugins/codex/packaged-runtime.test.mjs'));
  assert.ok(groups.agents.includes('test/plugins/codex/isolated-runtime.test.mjs'));
  assert.ok(groups.develop.includes('test/plugins/composer/develop.test.mjs'));
  assert.ok(groups.delivery.includes('test/plugins/composer/deliver.test.mjs'));
  assert.ok(groups.pi.includes('test/plugins/pi/fake-live.test.mjs'));
});

test('矩阵列出每一组，选错组不能误报通过', () => {
  const script = 'scripts/ci-tests.mjs';
  const matrix = JSON.parse(execFileSync(process.execPath, [script, '--matrix']));
  assert.deepEqual(matrix, Object.keys(testGroups()));
  const failed = spawnSync(process.execPath, [script, 'unknown'], { encoding: 'utf8' });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /未知或空的测试组/);
});

test('CI 分片合起来不重不漏地覆盖全部测试文件和切片', () => {
  const listed = JSON.parse(/shard: (\[[\d, ]+\])/.exec(readFileSync('.github/workflows/ci.yml', 'utf8'))[1]), count = listed.length;
  assert.deepEqual(listed, Array.from({ length: count }, (_, i) => i + 1), '矩阵里的分片编号恰好是 1 到 N');
  // 单独跑的有 4 份，分片比它少就做不到每个分片至多一个。
  for (const n of [1, 4, count]) {
    const bins = shards(n), pieces = bins.flatMap(bin => bin.pieces);
    assert.equal(bins.length, n);
    const expected = globSync(pattern).flatMap(file => { const k = Math.min(SLICES[file] ?? 1, n); return Array.from({ length: k }, (_, i) => `${file}#${k > 1 ? `${i + 1}/${k}` : null}`); });
    assert.deepEqual(pieces.map(p => `${p.file}#${p.slice}`).sort(), expected.sort());
    for (const bin of bins) assert.equal(new Set(bin.pieces.map(p => p.file)).size, bin.pieces.length, '同一文件的两份不能进同一分片');
    if (n > 1) for (const bin of bins) assert.ok(bin.pieces.filter(alone).length <= 1, '单独跑的每个分片至多一个');
    assert.ok(bins.some(bin => needs(bin).agy));
  }
  const files = globSync(pattern);
  assert.ok(files.some(file => ALONE.test(file)));
  for (const file of [...Object.keys(SLICES), ...Object.keys(JSON.parse(readFileSync('scripts/ci-durations.json', 'utf8')))].map(name => name.replace(/#.*$/, ''))) assert.ok(files.includes(file), `${file} 已经不在了`);
});

test('codex 隔离运行时的第 2 份单独成批，不和真 Chrome 的文件进同一分片；第 1 份照常并行', () => {
  const file = 'test/plugins/codex/isolated-runtime.test.mjs';
  const bins = shards(12), bin = bins.find(({ pieces }) => pieces.some(p => p.file === file && p.slice === '2/2'));
  assert.deepEqual(bin.pieces.filter(alone).map(p => `${p.file}#${p.slice}`), [`${file}#2/2`]);
  assert.ok(!bins.flatMap(b => b.pieces).filter(p => p.file === file && p.slice === '1/2').some(alone));
});

test('切开的文件：每个用例恰好在一份里跑，跳过的也算；没点名的文件照常全跑', t => {
  const root = mkdtempSync(join(tmpdir(), 'ci-slices-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a.test.mjs'), "import { it, test } from 'node:test';\nfor (const n of [1, 2, 3, 4, 5]) (n === 3 ? it : test)(`a${n}`, async t => { await t.test('inner', () => {}); });\ntest.skip('a6', () => {});\n");
  writeFileSync(join(root, 'b.test.mjs'), "import test, { before } from 'node:test';\nbefore(() => {});\ntest('b1', () => {});\n");
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const ran = slice => {
    const result = spawnSync(process.execPath, ['--import', join(process.cwd(), 'test/slice-loader.mjs'), '--test', '--test-reporter=tap', 'a.test.mjs', 'b.test.mjs'],
      { cwd: root, encoding: 'utf8', env: { ...env, CODA_TEST_SLICES: JSON.stringify({ 'a.test.mjs': slice }) } });
    return { status: result.status, names: [...result.stdout.matchAll(/^ok \d+ - (\w+)/gm)].map(m => m[1]) };
  };
  const [first, second] = [ran('1/2'), ran('2/2')];
  assert.deepEqual([first.status, second.status], [0, 0]);
  assert.deepEqual(first.names, ['a1', 'a3', 'a5', 'b1']);
  assert.deepEqual(second.names, ['a2', 'a4', 'a6', 'b1']);
  assert.notEqual(ran('3/2').status, 0);
  writeFileSync(join(root, 'a.test.mjs'), "import { describe, test } from 'node:test';\ndescribe('d', () => { test('a1', () => {}); });\n");
  assert.notEqual(ran('1/2').status, 0);
});

test('块阶段检查只挑改动涉及的插件的测试，develop 组留给 PR CI', t => {
  const root = mkdtempSync(join(tmpdir(), 'ci-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, args.join(' '));
  const write = path => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), path); };
  for (const path of ['plugins/composer/main.mjs', 'plugins/metrics/main.mjs', 'plugins/grok/main.mjs', 'test/plugins/composer/piece.test.mjs',
    'test/plugins/composer/develop.test.mjs', 'test/plugins/metrics-store.test.mjs', 'test/plugins/grok/entry.test.mjs', 'test/plugins/grok-bot/entry.test.mjs'])
    write(path);
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@example.invalid'); git('config', 'commit.gpgsign', 'false');
  git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'change');
  assert.deepEqual(changedTests('main', root), { ids: [], files: [], skipped: [] });
  write('plugins/composer/README.md'); write('plugins/metrics/view.mjs'); write('test/plugins/grok/more.test.mjs');
  git('add', '.'); git('commit', '-qm', 'change');
  assert.deepEqual(changedTests('main', root), {
    ids: ['composer', 'grok', 'metrics'],
    files: ['test/plugins/composer/piece.test.mjs', 'test/plugins/grok/entry.test.mjs', 'test/plugins/grok/more.test.mjs', 'test/plugins/metrics-store.test.mjs'],
    skipped: [],
  });
});

// 临时仓库：base 提交 paths，切到 change 分支；Git 默认给非 ASCII 路径加引号转义，这里显式打开免得受全局配置影响。
function repo(t, paths) {
  const root = mkdtempSync(join(tmpdir(), 'ci-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, args.join(' '));
  const write = (path, text) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); };
  for (const path of paths) write(path, 'base');
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@example.invalid'); git('config', 'commit.gpgsign', 'false');
  git('config', 'core.quotepath', 'true');
  git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'change');
  return { root, git, change: (...paths) => { for (const path of paths) write(path, 'change'); git('add', '.'); git('commit', '-qm', 'change'); } };
}

test('只改平铺的测试文件：认出它属于哪个插件，归不到插件的就跑它本身', t => {
  const { root, change } = repo(t, ['plugins/metrics/main.mjs', 'test/plugins/metrics-store.test.mjs', 'test/plugins/metrics-view.test.mjs',
    'test/plugins/compact-names.test.mjs', 'plugins/grok/main.mjs', 'test/plugins/grok/entry.test.mjs']);
  change('test/plugins/metrics-store.test.mjs');
  assert.deepEqual(changedTests('main', root), { ids: ['metrics'], files: ['test/plugins/metrics-store.test.mjs', 'test/plugins/metrics-view.test.mjs'], skipped: [] });
  change('test/plugins/compact-names.test.mjs');
  assert.deepEqual(changedTests('main', root), {
    ids: ['metrics'], files: ['test/plugins/compact-names.test.mjs', 'test/plugins/metrics-store.test.mjs', 'test/plugins/metrics-view.test.mjs'], skipped: [],
  });
});

test('只改一个文件名被 Git 转义的测试文件也认得出', t => {
  const { root, change } = repo(t, ['plugins/grok/main.mjs', 'test/plugins/grok/entry.test.mjs', 'plugins/metrics/main.mjs', 'test/plugins/metrics-store.test.mjs']);
  change('test/plugins/grok/中文.test.mjs');
  assert.deepEqual(changedTests('main', root), { ids: ['grok'], files: ['test/plugins/grok/entry.test.mjs', 'test/plugins/grok/中文.test.mjs'], skipped: [] });
});

test('把插件下的文件移出插件，来源插件的测试也要选中', t => {
  const { root, git } = repo(t, ['plugins/grok/helper.mjs', 'plugins/grok/main.mjs', 'test/plugins/grok/entry.test.mjs', 'plugins/metrics/main.mjs']);
  mkdirSync(join(root, 'test/helpers'), { recursive: true });
  git('mv', 'plugins/grok/helper.mjs', 'test/helpers/helper.mjs'); git('commit', '-qm', 'move');
  assert.deepEqual(changedTests('main', root), { ids: ['grok'], files: ['test/plugins/grok/entry.test.mjs'], skipped: [] });
});

test('本地同时选中分支提交、已暂存、未暂存和未跟踪的文件，块检查仍只看提交', t => {
  const { root, git, change } = repo(t, ['.gitignore', 'plugins/composer/main.mjs', 'plugins/grok/main.mjs',
    'plugins/metrics/main.mjs', 'plugins/review/main.mjs', 'plugins/other/main.mjs', 'test/plugins/other.test.mjs',
    'test/plugins/composer/develop.test.mjs', 'test/plugins/composer/piece.test.mjs', 'test/plugins/grok/entry.test.mjs',
    'test/plugins/metrics-view.test.mjs', 'test/plugins/review/simple.test.mjs']);
  change('plugins/composer/main.mjs');
  git('rm', '-q', 'plugins/grok/main.mjs');
  writeFileSync(join(root, 'plugins/metrics/main.mjs'), 'unstaged');
  writeFileSync(join(root, 'plugins/review/新文件.mjs'), 'new');
  writeFileSync(join(root, 'test/新增.test.mjs'), 'new');
  writeFileSync(join(root, '.gitignore'), '*.ignored\n');
  writeFileSync(join(root, 'plugins/other/build.ignored'), 'ignored');
  assert.deepEqual(changedTests('main', root), { ids: ['composer'], files: ['test/plugins/composer/piece.test.mjs'], skipped: [] });
  assert.deepEqual(changedTests('main', root, { local: true }), {
    ids: ['composer', 'grok', 'metrics', 'review'],
    files: ['test/plugins/composer/piece.test.mjs', 'test/plugins/grok/entry.test.mjs', 'test/plugins/metrics-view.test.mjs',
      'test/plugins/review/simple.test.mjs', 'test/新增.test.mjs'],
    skipped: [],
  });
});

const script = join(process.cwd(), 'scripts/ci-tests.mjs');
function options(cwd) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return { cwd, env, encoding: 'utf8', timeout: 30_000 };
}
const cli = (cwd, ...args) => spawnSync(process.execPath, [script, ...args], options(cwd));

test('本地默认比较 origin/main，空集不跑全套，加载 WebView 映射，失败码透传', t => {
  const { root, git } = repo(t, ['plugins/demo/main.mjs', 'test/coda-view-loader.mjs', 'test/unrelated.test.mjs']);
  git('update-ref', 'refs/remotes/origin/main', 'main');
  const empty = cli(root, '--local');
  assert.equal(empty.status, 0, empty.stdout + empty.stderr);
  assert.match(empty.stdout, /0 个测试文件/);
  writeFileSync(join(root, 'test/coda-view-loader.mjs'), 'globalThis.loaded = true;');
  writeFileSync(join(root, 'test/demo.test.mjs'), "import assert from 'node:assert/strict'; assert.equal(globalThis.loaded, true);");
  const local = cli(root, '--local');
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.match(local.stdout, /1 个测试文件/);
  const all = cli(root, '--all');
  assert.equal(all.status, 1, all.stdout + all.stderr);
  assert.match(all.stdout + all.stderr, /unrelated.test.mjs/);
  writeFileSync(join(root, 'test/demo.test.mjs'), "throw Error('local failure');");
  assert.equal(cli(root, '--local').status, 1);
});

test('一棵工作树同时只能跑一次，另一棵能独立跑，结束后可再跑', async t => {
  const { root, git } = repo(t, ['plugins/demo/main.mjs', 'test/coda-view-loader.mjs']);
  const other = join(root, 'linked');
  git('worktree', 'add', '--detach', '-q', other, 'main');
  for (const dir of [root, other]) writeFileSync(join(dir, 'test/coda-view-loader.mjs'), '');
  writeFileSync(join(other, 'test/other.test.mjs'), "console.log('linked ran');");
  writeFileSync(join(root, 'test/wait.test.mjs'), `
    import { existsSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    console.log('holding lock');
    while (existsSync('hold')) await setTimeout(25);
  `);
  const hold = join(root, 'hold');
  writeFileSync(hold, '');
  const first = spawn(process.execPath, [script, '--local', 'main'], options(root));
  const done = once(first, 'close');
  const lines = createInterface({ input: first.stdout });
  try {
    let ready = false;
    for await (const line of lines) {
      if (line.includes('holding lock')) { ready = true; break; }
    }
    assert.ok(ready, '第一轮已经开始执行测试');
    for (const args of [['--local', 'main'], ['--all'], ['--changed', 'main'], ['other'], ['--shard', '1/1']]) {
      const blocked = cli(root, ...args);
      assert.equal(blocked.status, 1);
      assert.match(blocked.stderr, /当前工作树已有插件测试在运行/);
    }
    const linked = cli(other, '--local', 'main');
    assert.equal(linked.status, 0, linked.stdout + linked.stderr);
    assert.match(linked.stdout, /linked ran/);
  } finally {
    rmSync(hold);
    await done;
  }
  assert.equal(first.exitCode, 0);
  const again = cli(root, '--local', 'main');
  assert.equal(again.status, 0, again.stdout + again.stderr);
});

test('只改要额外环境（Pi 程序、agy）的独立测试：没有 Pi 时不失败，明确标出交给 PR CI', t => {
  const sealed = 'test/scripts/check-plugin-runtime-sealed.test.mjs';
  const { root, change } = repo(t, ['plugins/pi/package.json', sealed]);
  mkdirSync(join(root, 'scripts')); for (const file of ['scripts/ci-tests.mjs', 'test/file-durations.mjs']) copyFileSync(file, join(root, file));
  change(sealed);
  assert.deepEqual(changedTests('main', root), { ids: [], files: [], skipped: [sealed] });
  const result = spawnSync(process.execPath, ['scripts/ci-tests.mjs', '--changed', 'main'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`需额外环境，交给 PR CI：${sealed}`));
});

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ALONE, alone, changedTests, needs, pattern, SLICES, shards, testArgs, testGroups } from '../../scripts/ci-tests.mjs';

test('CI 分组不重不漏地运行 npm test，保留 WebView 加载器和 Agent 净室门禁', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(scripts.test, `node ${testArgs.join(' ')} '${pattern}'`);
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

test('CI 分片合起来不重不漏地覆盖 npm test 的全部文件和切片', () => {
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

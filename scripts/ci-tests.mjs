// 全部测试按目录分组（块检查与本地复跑用），PR CI 按实测耗时装成几个分片并行跑（--shard i/n）。两种分法用同一份文件清单，
// 新文件自动进来：没有实测数字的按 DEFAULT_SECONDS 估。
// --changed <base>：块阶段的 Coda 项目检查（.coda/workflows/plugin-check.bpmn）只跑与 <base> 的分叉点相比改动涉及的插件的测试。
// npm test（--local）用同一套筛选规则，再看暂存、未暂存和未跟踪的文件。
import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import fileDurations from '../test/file-durations.mjs';

const testArgs = ['--import', './test/coda-view-loader.mjs'];
export const pattern = 'test/**/*.test.mjs';

// 不用合并方式或 PR head 的 tree 推断测过什么。ci.yml 的 check 汇总步骤同时列出
// 实际检出的合并树和整个矩阵的结果；纯规则 PR 也能过 check，但 tests=skipped。
export function testedByPR(sha, tree, api) {
  const [pr] = api(`commits/${sha}/pulls`);
  if (!pr?.merged_at || pr.merge_commit_sha !== sha || pr.base.ref !== 'main' || pr.head.repo?.id !== pr.base.repo.id) return false;
  const [run] = api(`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=1`).workflow_runs;
  if (run?.conclusion !== 'success' || run.head_sha !== pr.head.sha || run.run_attempt !== 1) return false;
  const name = `refs/pull/${pr.number}/merge · ${tree} · tests=success`;
  return api(`actions/runs/${run.id}/jobs`).jobs.some(job => job.name === 'check' && job.conclusion === 'success'
    && job.steps.some(step => step.name === name && step.conclusion === 'success'));
}

// 只认事件中这版 PR 从分叉点到 head 的完整差异。改名拆成删、增，普通文件两端都读原始内容。
export function rulesOnly(pr, cwd = process.cwd()) {
  const count = pr?.changed_files, base = pr?.base?.sha, head = pr?.head?.sha;
  if (![1, 2].includes(count) || ![base, head].every(sha => /^[0-9a-f]{40}$/.test(sha))) return false;
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  try {
    if (git('rev-parse', '--is-shallow-repository').toString().trim() !== 'false') return false;
    const fields = git('diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--ignore-submodules=none',
      '--merge-base', base, head, '--').toString().split('\0');
    if (fields.pop() !== '' || fields.length !== 2 * count) return false;
    for (let i = 0; i < fields.length; i += 2) {
      if (!['AGENTS.md', '.coda/review.md'].includes(fields[i + 1])) return false;
      const match = /^:100644 100644 ([0-9a-f]{40}) ([0-9a-f]{40}) M$/.exec(fields[i]);
      if (!match) return false;
      for (const hash of match.slice(1)) {
        const blob = git('cat-file', 'blob', hash);
        if (!isUtf8(blob) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(blob.toString())) return false;
      }
    }
    return true;
  } catch {
    return false; // 提交、分叉点或文件读不全，照跑全部分片。
  }
}

export function testGroups(cwd = process.cwd()) {
  return Object.groupBy(globSync(pattern, { cwd }).sort(), file => {
    if (file.startsWith('test/plugins/composer/develop')) return 'develop';
    if (file.startsWith('test/plugins/composer/') || file.startsWith('test/plugins/review/')) return 'delivery';
    if (/^test\/plugins\/(antigravity|claude|codex)\//.test(file)) return 'agents';
    // 这一组要 plugins/pi 的开发依赖（Pi 程序）。
    if (file.startsWith('test/plugins/pi/')) return 'pi';
    return 'other';
  });
}

// 单个文件就比一个分片该跑的时间长的，按顶层用例再切成几份，由 test/slice-loader.mjs 照 CODA_TEST_SLICES 只登记自己那份。
// 能切的前提：用例各自独立，不靠同文件里前一个用例留下的状态。
export const SLICES = {
  'test/plugins/composer/develop.test.mjs': 6, 'test/plugins/composer/deliver.test.mjs': 9, 'test/plugins/composer/develop-contract.test.mjs': 3,
  'test/plugins/composer/piece.test.mjs': 2, 'test/plugins/composer/deliver-acceptance.test.mjs': 2, 'test/plugins/composer/develop-acceptance.test.mjs': 2,
  'test/plugins/codex/packaged-runtime.test.mjs': 3, 'test/plugins/codex/isolated-runtime.test.mjs': 2,
  'test/scripts/check-plugin-runtime-sealed.test.mjs': 4,
};
// 别的测试抢 CPU 时会超时的：对着真 Chrome 画面断言的文件等不到画面；codex 隔离运行时第 2 份里起真 CLI 的用例超过时限。
// 每个分片至多一个，等这个分片别的都跑完再单独跑，装箱时按独占整台机器算。切开的文件按份认（file#i/n）。
export const ALONE = /^test\/plugins\/(remote-browser\/(.+-)?chrome\.test\.mjs|codex\/isolated-runtime\.test\.mjs#2\/2)$/;
export const alone = ({ file, slice }) => ALONE.test(slice ? `${file}#${slice}` : file);
const AT_ONCE = 3; // 一次本地测试或一个 CI 分片同时跑几个文件
const DEFAULT_SECONDS = 0.5; // 表里只记 1 秒以上的
const FILE_SECONDS = 1; // 每个文件起进程、加载模块的固定开销

// 第 i 个分片要跑的文件与切片：从最慢的装起，每次放进当前最轻的分片；同一文件的几份放进不同分片。结果只由文件清单和耗时表决定，各分片各算各的也一致。
export function shards(count, files = globSync(pattern).sort(), durations = JSON.parse(readFileSync('scripts/ci-durations.json', 'utf8')), slices = SLICES) {
  // 切开的文件按每一份的实测（file#i/n）；换了份数、还没有新数字时，用旧的几份合计来分。
  const totals = {};
  for (const [name, seconds] of Object.entries(durations)) { const [file] = name.split('#'); totals[file] = (totals[file] ?? 0) + seconds; }
  const pieces = files.flatMap(file => {
    const n = Math.min(slices[file] ?? 1, count), whole = (totals[file] ?? DEFAULT_SECONDS) / n;
    return Array.from({ length: n }, (_, i) => {
      const slice = n > 1 ? `${i + 1}/${n}` : null;
      return { file, slice, seconds: ((durations[`${file}#${slice}`] ?? whole) + FILE_SECONDS) * (alone({ file, slice }) ? AT_ONCE : 1) };
    });
  }).sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const bins = Array.from({ length: count }, () => ({ seconds: 0, pieces: [] }));
  for (const piece of pieces) {
    const free = bins.filter(b => !b.pieces.some(p => p.file === piece.file || alone(p) && alone(piece)));
    const bin = (free.length ? free : bins).reduce((least, b) => b.seconds < least.seconds ? b : least);
    bin.pieces.push(piece); bin.seconds += piece.seconds;
  }
  return bins;
}
// 这个分片要不要另装 agy：ci.yml 按它决定跑不跑那一步。
export const needs = ({ pieces }) => ({ agy: pieces.some(({ file }) => extraEnvironment.includes(file)) });
function shardOf(value) {
  const [, i, n] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? '') ?? [];
  if (!n || Number(i) > Number(n)) throw new Error(`分片写成 i/n：${value}`);
  return shards(Number(n))[i - 1];
}

// 一个路径归哪个插件，没有归属是 undefined：plugins/<id>/…、test/plugins/<id>/…，以及平铺的 test/plugins/<id>.test.mjs、
// test/plugins/<id>-*.test.mjs（几个插件名都对得上取最长的，grok-bot-x.test.mjs 归 grok-bot）。
export function owner(path, ids) {
  const nested = /^(?:test\/)?plugins\/([^/]+)\//.exec(path)?.[1];
  if (nested) return nested;
  const flat = /^test\/plugins\/([^/]+)\.test\.mjs$/.exec(path)?.[1];
  return flat && ids.filter(id => flat === id || flat.startsWith(`${id}-`)).sort((a, b) => b.length - a.length)[0];
}

// ci.yml 只给有这些测试的分片另装 agy（钉死的 Linux x64 二进制），Pi 程序每个分片都装，块检查准备不了，跳过并写明交给 PR CI。
export const extraEnvironment = ['test/scripts/check-plugin-runtime-sealed.test.mjs'];

// 改动归到哪些插件，就跑归这些插件的测试；改了却归不到插件的测试文件跑它本身。移动按删除加新增算，来源与目标都参与归属。
// develop 组单独就要好几分钟，留给 PR CI。
export function changedTests(base, cwd = process.cwd(), { local = false } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const fork = git('merge-base', base, 'HEAD').trim();
  const plugins = readdirSync(join(cwd, 'plugins'));
  const paths = ['--', 'plugins/', 'test/'];
  const diff = (...args) => git('diff', '--name-only', '-z', '--no-renames', ...args, ...paths);
  let names = diff(fork, 'HEAD');
  if (local) {
    // 分开取并集：例如暂存了改动后又在工作区把文件改回原样，仍该测这个插件。
    names += diff('--cached', 'HEAD') + diff() + git('ls-files', '--others', '--exclude-standard', '-z', ...paths);
  }
  const changed = names.split('\0').filter(Boolean);
  const ids = [...new Set(changed.map(path => owner(path, plugins)).filter(Boolean))].sort();
  const { develop, ...rest } = testGroups(cwd);
  const selected = Object.values(rest).flat().sort().filter(file => {
    const id = owner(file, plugins);
    return id ? ids.includes(id) : changed.includes(file);
  });
  return { ids, files: selected.filter(file => !extraEnvironment.includes(file)), skipped: selected.filter(file => extraEnvironment.includes(file)) };
}

async function runFiles(files, { shard = false } = {}) {
  if (!files.length) return;
  const execArgv = shard ? ['--import', './test/slice-loader.mjs', ...testArgs] : testArgs;
  const events = run({ files: files.map(file => resolve(file)), concurrency: AT_ONCE, execArgv });
  events.on('test:fail', ({ todo }) => { if (todo === undefined || todo === false) process.exitCode = 1; });
  const reporters = shard ? [new spec(), fileDurations] : [new spec()];
  await Promise.all(reporters.map(reporter => finished(events.compose(reporter).on('data', text => process.stdout.write(text)))));
}

async function main([group, base]) {
  if (group === '--pr-tested') {
    const { GITHUB_REPOSITORY, GITHUB_SHA } = process.env;
    const api = path => JSON.parse(execFileSync('gh', ['api', `repos/${GITHUB_REPOSITORY}/${path}`], { timeout: 10000 }));
    try {
      const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
      console.log(`tested=${testedByPR(GITHUB_SHA, tree, api)}`);
    } catch (error) {
      console.error(`无法确认 PR 检查，照跑全量：${error.message}`);
    }
    return;
  }
  if (group === '--rules-only') {
    const { pull_request } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    console.log(`only=${rulesOnly(pull_request)}`);
    return;
  }
  if (group === '--matrix') {
    console.log(JSON.stringify(Object.keys(testGroups())));
    return;
  }
  if (group === '--needs') {
    for (const [name, value] of Object.entries(needs(shardOf(base)))) console.log(`${name}=${value}`);
    return;
  }
  const byChange = group === '--local' || group === '--changed';
  const named = !byChange && group !== '--shard' && group !== '--all';
  const groupFiles = named && testGroups()[group];
  if (named && !groupFiles?.length) throw new Error(`未知或空的测试组：${group}`);
  if (group === '--changed' && !base) throw new Error('用法：node scripts/ci-tests.mjs --changed <base>');

  // Git 给每个工作树单独的管理目录。空事务只借操作系统的文件锁，进程异常退出也释放，不删除锁文件。
  const dir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trimEnd();
  using lock = new DatabaseSync(join(dir, 'coda-plugin-tests.sqlite'), { timeout: 0 });
  try { lock.exec('BEGIN EXCLUSIVE'); }
  catch (error) {
    if (error.errcode !== 5) throw error; // SQLITE_BUSY
    console.error('当前工作树已有插件测试在运行，请等它结束后再试。');
    process.exitCode = 1;
    return;
  }

  if (byChange) {
    const { ids, files, skipped } = changedTests(base ?? 'origin/main', process.cwd(), { local: group === '--local' });
    for (const file of skipped) console.log(`需额外环境，交给 PR CI：${file}`);
    console.log(`改动涉及的插件：${ids.join('、') || '无'} · ${files.length} 个测试文件`);
    if (files.length && group === '--changed') {
      // 和 ci.yml 一样：装各插件自己的依赖（独立测试也会用到别的插件，所以全装），pi 另装开发依赖（Pi 程序）。
      execFileSync(process.execPath, ['scripts/install-plugins.mjs'], { stdio: 'inherit' });
      if (ids.includes('pi')) execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: 'plugins/pi', stdio: 'inherit' });
    }
    await runFiles(files);
  } else if (group === '--shard') {
    const { pieces, seconds } = shardOf(base);
    console.log(`分片 ${base} · ${pieces.length} 个测试文件 · 预计合计 ${Math.round(seconds)} 秒`);
    const slices = Object.fromEntries(pieces.filter(p => p.slice).map(p => [p.file, p.slice]));
    for (const [file, slice] of Object.entries(slices)) console.log(`只跑其中一份 ${slice}：${file}`);
    process.env.CODA_TEST_SLICES = JSON.stringify(slices);
    // 不用命令行的 --test：它按路径排序，最重的文件可能最后才开始。这里照装箱的次序，重的先跑。
    for (const batch of [pieces.filter(p => !alone(p)), pieces.filter(alone)]) {
      await runFiles(batch.map(p => p.file), { shard: true });
    }
  } else {
    const files = group === '--all' ? globSync(pattern).sort() : groupFiles;
    console.log(`${group} · ${files.length} 个测试文件`);
    await runFiles(files);
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv.slice(2));

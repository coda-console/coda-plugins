#!/usr/bin/env node
// 等一个已合入 main 的提交带来的 npm 版本发布出来（.coda/workflows/wait-release.bpmn）。每个包两样都齐才算数：
// 覆盖这个提交且清单里还是该版本的 publish.yml 运行成功了（本提交的，或含着它的后续提交的），npm 上有该版本的 integrity。
// 运行失败不算完：重跑、手动补触发或后续推送都还能发出去。
//   WAIT_COMMIT=<40 位小写 SHA> [WAIT_PACKAGES=<包名，逗号或空格分隔>] node scripts/wait-release.mjs
// 可发布包的认法与 publish-npm.mjs 的 packages() 相同，只是从提交里读，不看工作区。
import { spawnSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { REGISTRY, REPO, WORKFLOW } from './publish-npm.mjs';

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^@coda-console\/[a-z][a-z0-9-]*$/;
const SCOPE = `--@coda-console:registry=${REGISTRY}`;
export const INTERVAL_MS = 20_000;
// 比流程步骤的 15 分钟短：超时由本脚本带着「还差什么」退出，不等宿主掐掉。
export const TIMEOUT_MS = 14 * 60_000;
// gh、npm、git 连续这么多轮查不成就停，免得没登录、断网时一直空等。
const MAX_FAILURES = 5;

function tools(run, cwd) {
  const call = (command, args) => run(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const why = result => result.error?.message ?? (result.stderr?.trim() || result.stdout?.trim() || `退出码 ${result.status}`);
  const git = (...args) => {
    const result = call('git', args);
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${why(result)}`);
    return result.stdout;
  };
  const has = sha => call('git', ['cat-file', '-e', `${sha}^{commit}`]).status === 0;
  const ensure = sha => {
    if (!has(sha)) git('fetch', '--quiet', 'origin', sha);
    if (!has(sha)) throw new Error(`取不到提交 ${sha}`);
  };
  const isAncestor = (ancestor, ref) => {
    const result = call('git', ['merge-base', '--is-ancestor', ancestor, ref]);
    if (result.status !== 0 && result.status !== 1) throw new Error(`判断 ${ref} 是否含 ${ancestor.slice(0, 8)} 失败：${why(result)}`);
    return result.status === 0;
  };
  // 当前主分支的提交：有 origin 就先取它的 main，取不到即失败；没有 origin（单测的临时仓）才看本地引用。
  const main = () => {
    if (call('git', ['remote', 'get-url', 'origin']).status === 0) git('fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main');
    for (const ref of ['refs/remotes/origin/main', 'refs/heads/main']) {
      const result = call('git', ['rev-parse', '--verify', '--quiet', ref]);
      if (result.status === 0) return result.stdout.trim();
    }
    throw new Error('找不到 main 分支');
  };
  return { call, why, git, has, ensure, isAncestor, main };
}

// 某个提交上的各插件清单：名字 → { version, private }。
function manifestsAt({ git }, commit) {
  const found = new Map();
  for (const path of git('ls-tree', '-r', '-z', '--name-only', commit, '--', 'plugins/').split('\0')) {
    if (!/^plugins\/[^/]+\/package\.json$/.test(path)) continue;
    const manifest = JSON.parse(git('cat-file', 'blob', `${commit}:${path}`));
    const isPrivate = manifest.private === true;
    if (!isPrivate && (!NAME.test(manifest.name) || manifest.publishConfig?.access !== 'public'))
      throw new Error(`${commit.slice(0, 8)} 的 ${path.replace('/package.json', '')} 没有公开的 @coda-console 包名`);
    found.set(manifest.name, { version: manifest.version, private: isPrivate, path });
  }
  return found;
}

// 要等的 { package, version }。
export function targets(repo, commit, packages = '') {
  const now = manifestsAt(repo, commit);
  const names = [...new Set(packages.split(/[\s,，、]+/).filter(Boolean))];
  if (names.length) return names.map(name => {
    const manifest = now.get(name);
    if (!manifest) throw new Error(`${name} 不在 ${commit.slice(0, 8)} 的包清单里`);
    if (manifest.private) throw new Error(`${name} 是 private 包，不发布`);
    return { package: name, version: manifest.version };
  });
  // 第一父提交：从提交对象里读，浅克隆时缺了就取回来，不当成没有父提交。
  const parent = /^parent ([0-9a-f]{40})$/m.exec(repo.git('cat-file', 'commit', commit).split('\n\n')[0])?.[1];
  if (parent) repo.ensure(parent);
  const before = parent ? manifestsAt(repo, parent) : new Map();
  return [...now].filter(([name, { version, private: hidden }]) => !hidden && (before.get(name)?.private !== false || before.get(name).version !== version))
    .map(([name, { version }]) => ({ package: name, version }));
}

// npm 上这个版本的 integrity；还没有是 null，查不成抛错。先按本机 npm 配置查，不成再指明官方 registry。
export function integrityOf({ call, why }, name, version) {
  let problem;
  for (const extra of [[], [SCOPE]]) {
    const result = call('npm', ['view', `${name}@${version}`, 'dist.integrity', '--json', ...extra]);
    let data;
    try { data = result.stdout?.trim() ? JSON.parse(result.stdout) : null; } catch { problem = why(result); continue; }
    if (result.status === 0 && typeof data === 'string' && /^sha512-[A-Za-z0-9+/]+=*$/.test(data)) return data;
    problem = result.status === 0 && data === null || data?.error?.code === 'E404' ? null : why(result);
  }
  if (problem === null) return null;
  throw new Error(`读取 ${name}@${version} 失败：${problem}`);
}

// 回执里的运行编号：正整数或非空文字；别的（没有、null）不能写进回执。
export function runId(source) {
  const id = source?.databaseId;
  if (Number.isSafeInteger(id) && id > 0 || typeof id === 'string' && id.trim()) return String(id).trim();
  throw new Error(`发布运行没有有效的编号：${JSON.stringify(id) ?? '没有 databaseId'}`);
}

export async function waitRelease({ commit, packages = '', cwd = process.cwd(), run = spawnSync, sleep = delay, now = Date.now,
  intervalMs = INTERVAL_MS, timeoutMs = TIMEOUT_MS, log = console.log }) {
  if (!SHA.test(commit ?? '')) throw new Error(`commit 须是 40 位小写提交号：${JSON.stringify(commit)}`);
  const repo = tools(run, cwd);
  repo.ensure(commit);
  const merged = repo.main();
  if (!repo.isAncestor(commit, merged)) throw new Error(`提交 ${commit.slice(0, 8)} 尚未合入 main（main 现在是 ${merged.slice(0, 8)}），不等发布`);
  const wanted = targets(repo, commit, packages);
  const receipts = [];
  const done = () => ({ outcome: 'published', receipts: wanted.map(({ package: name }) => receipts.find(receipt => receipt.package === name)) });
  if (!wanted.length) {
    log(`${commit.slice(0, 8)} 没有改可发布包的版本，不用等`);
    return done();
  }
  const spec = target => `${target.package}@${target.version}`;
  log(`等 ${wanted.map(spec).join('、')}`);

  const covers = new Map(), versions = new Map(), manifests = manifestsAt(repo, commit);
  // 运行的提交是不是 commit 本身或它的后代；本地没有就先取，取不到（分支上已经没有）按不覆盖算。
  const covering = sha => {
    if (!covers.has(sha)) {
      if (!repo.has(sha)) repo.call('git', ['fetch', '--quiet', 'origin', sha]);
      if (!repo.has(sha)) return false;
      covers.set(sha, repo.isAncestor(commit, sha));
    }
    return covers.get(sha);
  };
  // 某个提交上这个包要发的版本；删掉了或设成 private 是 undefined。先读它原来目录里的清单，挪了地方才整个找。
  const versionAt = (sha, name) => {
    const key = `${sha} ${name}`;
    if (!versions.has(key)) {
      const result = repo.call('git', ['cat-file', 'blob', `${sha}:${manifests.get(name).path}`]);
      let manifest = result.status === 0 ? JSON.parse(result.stdout) : null;
      if (manifest?.name !== name) manifest = manifestsAt(repo, sha).get(name);
      versions.set(key, manifest && manifest.private !== true ? manifest.version : undefined);
    }
    return versions.get(key);
  };
  const listRuns = (...filter) => {
    // 只有 main 上的运行会真的发布（publish job 限定 refs/heads/main）。
    const result = repo.call('gh', ['run', 'list', '-R', REPO, '--workflow', WORKFLOW, '--branch', 'main', '--limit', '100', '--json', 'databaseId,headSha,status,conclusion', ...filter]);
    if (result.status !== 0) throw new Error(`读取 ${WORKFLOW} 的运行失败：${repo.why(result)}`);
    return JSON.parse(result.stdout);
  };
  const passed = entry => entry.status === 'completed' && entry.conclusion === 'success';
  // 版本已在 npm 上，列出的运行里没有带着它的（提交太早，掉出了最近 100 次）：从 commit 起同版本的那一段逐个按提交补查。
  const olderRun = target => {
    const later = repo.git('rev-list', '--first-parent', '--reverse', `${commit}..${merged}`).split('\n').filter(Boolean);
    for (const sha of [commit, ...later.slice(0, 9)].filter(covering)) {
      if (versionAt(sha, target.package) !== target.version) return undefined;
      const found = listRuns('--commit', sha).find(passed);
      if (found) return found;
    }
    return undefined;
  };
  const link = id => `https://github.com/${REPO}/actions/runs/${id}`;
  const links = runs => runs.slice(-5).map(entry => `${link(entry.databaseId)}（${entry.conclusion}）`).join('、');

  const deadline = now() + timeoutMs;
  let pending = wanted, failures = 0, progress = '还没查到结果';
  for (;;) {
    let dead;
    try {
      // 先看运行再看 npm：运行成功在前，版本出现在后，这个次序不会把刚发完的看成没发。
      const runs = listRuns().filter(entry => covering(entry.headSha)).sort((a, b) => a.databaseId - b.databaseId);
      const succeeded = runs.filter(passed);
      const running = runs.filter(entry => entry.status !== 'completed');
      const failed = runs.filter(entry => entry.status === 'completed' && !passed(entry));
      const missing = [], lost = [];
      for (const target of pending) {
        const integrity = integrityOf(repo, target.package, target.version);
        // 只认清单里还是这个版本的成功运行：后续升过版本的运行没有发它。
        let source = succeeded.find(entry => versionAt(entry.headSha, target.package) === target.version);
        if (integrity && !source) source = olderRun(target);
        if (integrity && source) {
          receipts.push({ package: target.package, version: target.version, integrity, commit, sourceRun: runId(source) });
          log(`${spec(target)} 已发布（运行 ${link(source.databaseId)}）`);
          continue;
        }
        missing.push({ ...target, integrity });
        // 确定等不到了：覆盖它的运行都结束了，且后续成功运行上它已不是这个版本，或 main 上这个包没了。只是失败的话还能重跑、补触发。
        if (!integrity && !source && runs.length && !running.length && (succeeded.length || versionAt(repo.main(), target.package) === undefined)) lost.push(target);
      }
      pending = missing.map(({ package: name, version }) => ({ package: name, version }));
      failures = 0;
      if (!pending.length) return done();
      if (lost.length) dead = `发布失败：npm 上没有 ${lost.map(spec).join('、')}，后续提交已改了版本、删掉了包或设为 private，不会再发。`
        + `覆盖 ${commit.slice(0, 8)} 的运行：${links(runs)}`;
      progress = `还差 ${missing.map(target => `${spec(target)}（npm ${target.integrity ? '已有' : '还没有'}）`).join('、')}；`
        + (running.length ? `运行中 ${running.map(entry => link(entry.databaseId)).join('、')}`
          : succeeded.length ? '覆盖它的运行已成功' : runs.length ? '覆盖它的运行没有成功的，等重跑或新的运行' : '还没有覆盖它的运行')
        + (failed.length ? `；没成功的运行 ${links(failed)}` : '');
    } catch (error) {
      if (++failures >= MAX_FAILURES) throw new Error(`连续 ${failures} 次查不成，停止等待：${error.message}`);
      progress = error.message;
    }
    if (dead) throw new Error(dead);
    if (now() >= deadline) throw new Error(`等了 ${Math.round(timeoutMs / 60_000)} 分钟没等到：${progress}`);
    log(progress);
    await sleep(intervalMs);
  }
}

export async function main(env = process.env, options = {}) {
  const { outcome, receipts } = await waitRelease({ commit: env.WAIT_COMMIT, packages: env.WAIT_PACKAGES ?? '', ...options });
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `outcome=${outcome}\nreceipts=${JSON.stringify(receipts)}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, receipts.length
    ? `${receipts.map(({ package: name, version }) => `- ${name}@${version} 已发布`).join('\n')}\n` : '没有要发布的版本\n');
}

// 直接运行时才执行。启动路径可能是符号链接；被 import() 时 argv[1] 也可能不存在，都按不是直接运行。
function direct() {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}
if (direct()) await main();

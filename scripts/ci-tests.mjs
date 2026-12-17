// npm test 的全部文件按耗时分组。一次归类，矩阵与各组运行共用同一份清单；新目录默认进其余测试。
// --changed <base>：块阶段的 Coda 项目检查（.coda/workflows/plugin-check.bpmn）只跑与 <base> 的分叉点相比改动涉及的插件的测试。
import { execFileSync, spawnSync } from 'node:child_process';
import { globSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const testArgs = ['--import', './test/coda-view-loader.mjs', '--test'];
export const pattern = 'test/**/*.test.mjs';

export function testGroups(cwd = process.cwd()) {
  return Object.groupBy(globSync(pattern, { cwd }).sort(), file => {
    if (file.startsWith('test/plugins/composer/develop')) return 'develop';
    if (file.startsWith('test/plugins/composer/') || file.startsWith('test/plugins/review/')) return 'delivery';
    if (/^test\/plugins\/(antigravity|claude|codex)\//.test(file)) return 'agents';
    // ci.yml 只在这一组里装 plugins/pi 的开发依赖（Pi 程序），跑 Pi 兼容检查。
    if (file.startsWith('test/plugins/pi/')) return 'pi';
    return 'other';
  });
}

// 一个路径归哪个插件，没有归属是 undefined：plugins/<id>/…、test/plugins/<id>/…，以及平铺的 test/plugins/<id>.test.mjs、
// test/plugins/<id>-*.test.mjs（几个插件名都对得上取最长的，grok-bot-x.test.mjs 归 grok-bot）。
export function owner(path, ids) {
  const nested = /^(?:test\/)?plugins\/([^/]+)\//.exec(path)?.[1];
  if (nested) return nested;
  const flat = /^test\/plugins\/([^/]+)\.test\.mjs$/.exec(path)?.[1];
  return flat && ids.filter(id => flat === id || flat.startsWith(`${id}-`)).sort((a, b) => b.length - a.length)[0];
}

// ci.yml 只在 other 组给这些测试另装 Pi 程序与 agy（钉死的 Linux x64 二进制），块检查准备不了，跳过并写明交给 PR CI。
export const extraEnvironment = ['test/scripts/check-plugin-runtime-sealed.test.mjs'];

// 改动归到哪些插件，就跑归这些插件的测试；改了却归不到插件的测试文件跑它本身。移动按删除加新增算，来源与目标都参与归属。
// develop 组单独就要好几分钟，留给 PR CI。
export function changedTests(base, cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const fork = git('merge-base', base, 'HEAD').trim();
  const plugins = readdirSync(join(cwd, 'plugins'));
  const changed = git('diff', '--name-only', '-z', '--no-renames', fork, 'HEAD', '--', 'plugins/', 'test/').split('\0').filter(Boolean);
  const ids = [...new Set(changed.map(path => owner(path, plugins)).filter(Boolean))].sort();
  const { develop, ...rest } = testGroups(cwd);
  const selected = Object.values(rest).flat().sort().filter(file => {
    const id = owner(file, plugins);
    return id ? ids.includes(id) : changed.includes(file);
  });
  return { ids, files: selected.filter(file => !extraEnvironment.includes(file)), skipped: selected.filter(file => extraEnvironment.includes(file)) };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const groups = testGroups();
  const [group, base] = process.argv.slice(2);
  if (group === '--matrix') {
    console.log(JSON.stringify(Object.keys(groups)));
  } else if (group === '--changed') {
    if (!base) throw new Error('用法：node scripts/ci-tests.mjs --changed <base>');
    const { ids, files, skipped } = changedTests(base);
    for (const file of skipped) console.log(`需额外环境，交给 PR CI：${file}`);
    console.log(`改动涉及的插件：${ids.join('、') || '无'} · ${files.length} 个测试文件`);
    if (files.length) {
      // 和 ci.yml 一样：装各插件自己的依赖（独立测试也会用到别的插件，所以全装），pi 另装开发依赖（Pi 程序）。
      execFileSync(process.execPath, ['scripts/install-plugins.mjs'], { stdio: 'inherit' });
      if (ids.includes('pi')) execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: 'plugins/pi', stdio: 'inherit' });
      const result = spawnSync(process.execPath, [...testArgs, ...files], { stdio: 'inherit' });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    }
  } else {
    const files = groups[group];
    if (!files?.length) throw new Error(`未知或空的测试组：${group}`);
    console.log(`${group} · ${files.length} 个测试文件`);
    const result = spawnSync(process.execPath, [...testArgs, '--test-concurrency=3', ...files], { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}

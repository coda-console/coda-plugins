// npm test 的全部文件按耗时分组。一次归类，矩阵与各组运行共用同一份清单；新目录默认进其余测试。
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const testArgs = ['--import', './test/coda-view-loader.mjs', '--test'];
export const pattern = 'test/**/*.test.mjs';

export function testGroups() {
  return Object.groupBy(globSync(pattern).sort(), file => {
    if (file.startsWith('test/plugins/composer/develop')) return 'develop';
    if (file.startsWith('test/plugins/composer/') || file.startsWith('test/plugins/review/')) return 'delivery';
    if (/^test\/plugins\/(antigravity|claude|codex)\//.test(file)) return 'agents';
    // ci.yml 只在这一组里装 plugins/pi 的开发依赖（Pi 程序），跑 Pi 兼容检查。
    if (file.startsWith('test/plugins/pi/')) return 'pi';
    return 'other';
  });
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const groups = testGroups();
  const [group] = process.argv.slice(2);
  if (group === '--matrix') {
    console.log(JSON.stringify(Object.keys(groups)));
  } else {
    const files = groups[group];
    if (!files?.length) throw new Error(`未知或空的测试组：${group}`);
    console.log(`${group} · ${files.length} 个测试文件`);
    const result = spawnSync(process.execPath, [...testArgs, '--test-concurrency=3', ...files], { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}

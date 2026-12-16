// observe 自己的两份锁装出来的引擎：联网，不进 CI。设 CODA_TEST_NETWORK=1 才跑（npm 与 registry 要能连上）：
//   CODA_TEST_NETWORK=1 node --test test/plugins/observe/engine-install.test.mjs
// 静态部分（锁与清单一致、两份锁彼此一致）不要网络，在 scripts/check-plugins.mjs 的 observeLockProblems 与它的测试里。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { locateEngine, PLATFORMS } from '../../../plugins/observe/lib/engine.mjs';
import { OBSERVE_LOCKS } from '../../../scripts/check-plugins.mjs';
import { LOCK, packageName } from '../../../scripts/lib/observe-vm.mjs';

const observe = fileURLToPath(new URL('../../../plugins/observe', import.meta.url));
const readJson = file => JSON.parse(readFileSync(join(observe, file), 'utf8'));
const platform = `${process.platform}-${process.arch}`;
const online = process.env.CODA_TEST_NETWORK === '1' || '联网测试：设 CODA_TEST_NETWORK=1 才运行（会访问 npm registry，不进 CI）';

test('两份锁里三个平台子包的 integrity 与 registry 上钉住版本的 dist.integrity 一致', { skip: online === true ? false : online }, () => {
  const manifest = readJson('package.json');
  for (const file of OBSERVE_LOCKS) {
    const lock = readJson(file);
    for (const name of Object.keys(manifest.optionalDependencies)) {
      const version = manifest.optionalDependencies[name];
      const remote = execFileSync('npm', ['view', `${name}@${version}`, 'dist.integrity'], { encoding: 'utf8' }).trim();
      assert.equal(lock.packages[`node_modules/${name}`].integrity, remote, `${file} 的 ${name}@${version}`);
    }
  }
});

const skip = online !== true ? online : !PLATFORMS.includes(platform) && `当前平台 ${platform} 不在 observe 引擎的三个平台（${PLATFORMS.join('、')}）之内，没有对应子包可装`;
for (const file of OBSERVE_LOCKS) {
  test(`按 ${file} 在临时目录里 npm ci 后，locateEngine 解析到平台子包里能运行的引擎，-version 与锁定表一致`, { skip }, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'observe-install-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const name of ['package.json', file]) copyFileSync(join(observe, name), join(dir, name));
    execFileSync('npm', ['ci', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'pipe' });

    const engine = await locateEngine({ platform, resolve: createRequire(join(dir, 'package.json')).resolve });
    assert.equal(engine.path, join(dir, 'node_modules', packageName(platform), 'bin/victoria-metrics'), engine.reason);
    const version = execFileSync(engine.path, ['-version'], { encoding: 'utf8' }).trim();
    t.diagnostic(`${engine.path}：${version}`);
    assert.ok(version.includes(`-v${LOCK.version}-`), `${version} 与锁定表的 ${LOCK.version} 不符`);
  });
}

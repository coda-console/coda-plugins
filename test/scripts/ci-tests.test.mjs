import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pattern, testArgs, testGroups } from '../../scripts/ci-tests.mjs';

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

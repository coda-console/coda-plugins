// 改了的插件须升版本：只看 plugins/<id>/ 下的改动，新加的插件与只改测试的不比。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkVersions } from '../scripts/check-versions.mjs';

test('a changed plugin needs a higher version; tests, new plugins and untouched ones do not', t => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-versions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, args.join(' '));
  const write = (path, text) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); };
  const manifest = (id, version) => write(`plugins/${id}/package.json`, JSON.stringify({ name: id, version }));
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@example.invalid'); git('config', 'commit.gpgsign', 'false');
  manifest('codex', '1.4.0'); manifest('claude', '1.1.0'); write('plugins/codex/agent/entry.mjs', '1');
  git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'change');
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'change'); };

  write('test/plugins/codex/entry.test.mjs', 'test'); manifest('cursor', '0.1.0'); commit();
  assert.deepEqual(checkVersions('main', root), []);

  write('plugins/codex/agent/entry.mjs', '2'); commit();
  assert.deepEqual(checkVersions('main', root), ['plugins/codex 改了，version 须高于 1.4.0（现在是 1.4.0）']);
  manifest('codex', '1.3.9'); commit();
  assert.match(checkVersions('main', root)[0], /须高于 1\.4\.0（现在是 1\.3\.9）/);
  manifest('codex', 'next'); commit();
  assert.deepEqual(checkVersions('main', root), ['plugins/codex：version「next」不是 x.y.z']);
  manifest('codex', '1.4.1'); commit();
  assert.deepEqual(checkVersions('main', root), []);
  // 依赖锁文件变了也算改了插件（如 Dependabot 升 CLI）。
  write('plugins/claude/package-lock.json', '{}'); commit();
  assert.deepEqual(checkVersions('main', root), ['plugins/claude 改了，version 须高于 1.1.0（现在是 1.1.0）']);
  manifest('claude', '1.2.0'); commit();
  assert.deepEqual(checkVersions('main', root), []);
});

test('只改插件下一个中文文件名的文件（Git 默认加引号转义）也要升版本', t => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-versions-quoted-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, args.join(' '));
  const write = (path, text) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); };
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@example.invalid'); git('config', 'commit.gpgsign', 'false');
  git('config', 'core.quotepath', 'true');
  write('plugins/codex/package.json', JSON.stringify({ name: 'codex', version: '1.4.0' }));
  git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'change');
  write('plugins/codex/说明.md', 'x'); git('add', '.'); git('commit', '-qm', 'change');
  assert.deepEqual(checkVersions('main', root), ['plugins/codex 改了，version 须高于 1.4.0（现在是 1.4.0）']);
});

test('observe-vm 子包：锁定表的上游版本、LICENSE 或某个平台的条目变了，对应子包的 npm 版本必须同时升', t => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-versions-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, args.join(' '));
  const write = (path, text) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); };
  const platforms = ['darwin-arm64', 'linux-x64', 'linux-arm64'];
  const lock = (version, sha = 'a', license = 'l') => write('scripts/observe-vm-lock.json', JSON.stringify({ version, license: { sha256: license },
    platforms: Object.fromEntries(platforms.map(platform => [platform, { sha256: platform === 'linux-x64' ? sha : 'a' }])) }));
  const manifest = (platform, version) => write(`plugins/observe-vm-${platform}/package.json`, JSON.stringify({ name: platform, version }));
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@example.invalid'); git('config', 'commit.gpgsign', 'false');
  lock('1.158.0'); for (const platform of platforms) manifest(platform, '1.0.0');
  git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'change');
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'change'); };
  const behind = platform => `plugins/observe-vm-${platform} 改了，version 须高于 1.0.0（现在是 1.0.0）`;

  // 重新打包不动锁定表：不要求升版。
  write('plugins/observe-vm-linux-x64/README.md', 'x'); commit();
  assert.match(checkVersions('main', root)[0], /observe-vm-linux-x64 改了/);
  manifest('linux-x64', '1.0.1'); commit();
  assert.deepEqual(checkVersions('main', root), []);

  // 只有一个平台的摘要变了：只有它要升。
  lock('1.158.0', 'b'); commit();
  assert.deepEqual(checkVersions('main', root), []);
  manifest('linux-x64', '1.0.0'); commit();
  assert.deepEqual(checkVersions('main', root), [behind('linux-x64')]);
  manifest('linux-x64', '1.1.0'); commit();
  assert.deepEqual(checkVersions('main', root), []);

  // 上游版本变了：三个都要升，只升一个不够。
  lock('1.159.0', 'b'); commit();
  assert.deepEqual(checkVersions('main', root), [behind('darwin-arm64'), behind('linux-arm64')]);
  manifest('darwin-arm64', '1.0.1'); commit();
  assert.deepEqual(checkVersions('main', root), [behind('linux-arm64')]);
  manifest('linux-arm64', '1.0.1'); commit();
  assert.deepEqual(checkVersions('main', root), []);

  // LICENSE 变了同理：三个都要升。
  git('checkout', '-q', 'main'); git('checkout', '-qb', 'license');
  lock('1.158.0', 'a', 'other'); commit();
  assert.deepEqual(checkVersions('main', root), platforms.toSorted().map(behind));
});

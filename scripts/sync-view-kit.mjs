#!/usr/bin/env node
// 把 client 仓产出的页面库原样复制到 scripts/view-kit/v1/，每个文件的 sha256 记在 scripts/view-kit/lock.json。
// 副本只给类型检查、测试与预览用，不进任何插件的 npm 包；不手改。
//   node scripts/sync-view-kit.mjs <client 仓目录>
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './build-views.mjs';

// view-LICENSES 是副本里第三方代码的许可，跟着代码走。
const REQUIRED = ['view.js', 'view.css', 'view.d.ts', 'react.js', 'react-jsx-runtime.js', 'view-LICENSES'];
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const copies = dir => existsSync(dir) ? readdirSync(dir).sort() : [];

export function syncViewKit(client, root = ROOT) {
  // 页面库在哪个目录由 client 仓定：认放着全部这几个文件的那一个。
  const found = globSync('**/view.d.ts', { cwd: client, exclude: ['**/node_modules/**'] })
    .map(file => join(client, dirname(file))).filter(dir => REQUIRED.every(name => existsSync(join(dir, name))));
  if (found.length !== 1) throw new Error(`${client} 里放着 ${REQUIRED.join('、')} 的目录应恰有一个，找到 ${found.length} 个${found.length ? `：${found.join('、')}` : ''}`);
  const [from] = found, to = join(root, 'scripts/view-kit/v1');
  // 共享块固定以 view- 开头。
  const names = [...REQUIRED, ...readdirSync(from).filter(name => /^view-.*\.js$/.test(name))].sort();
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const name of names) copyFileSync(join(from, name), join(to, name));
  const lock = Object.fromEntries(names.map(name => [name, sha256(join(to, name))]));
  writeFileSync(join(root, 'scripts/view-kit/lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
  return names;
}

/** 副本与 lock.json 对不上的文件；两边都还没有时是空的。 */
export function lockProblems(root = ROOT) {
  const dir = join(root, 'scripts/view-kit/v1'), file = join(root, 'scripts/view-kit/lock.json');
  const lock = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return [...new Set([...copies(dir), ...Object.keys(lock)])].sort()
    .filter(name => !existsSync(join(dir, name)) || lock[name] !== sha256(join(dir, name)))
    .map(name => `scripts/view-kit/v1/${name} 与 lock.json 不一致：用 node scripts/sync-view-kit.mjs <client 仓目录> 重新复制`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [client] = process.argv.slice(2);
  if (!client) {
    console.error('用法：node scripts/sync-view-kit.mjs <client 仓目录>');
    process.exit(2);
  }
  for (const name of syncViewKit(client)) console.log(`scripts/view-kit/v1/${name}`);
}

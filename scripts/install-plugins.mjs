#!/usr/bin/env node
// Installs the npm dependencies of every plugin here that has a package-lock.json, as Coda installs a plugin's version
// directory: `npm ci` in the plugin's own directory, without dev dependencies or install scripts, optional (platform)
// packages included. The tests under test/plugins/ need them; the checker at the root does not.
//
//   node scripts/install-plugins.mjs [<插件 ID> …]
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const plugins = fileURLToPath(new URL('../plugins', import.meta.url));
const wanted = process.argv.slice(2);
const ids = readdirSync(plugins).filter(id => existsSync(join(plugins, id, 'package-lock.json')) && (!wanted.length || wanted.includes(id)));
for (const id of wanted) if (!ids.includes(id)) { console.error(`plugins/${id} 没有 package-lock.json`); process.exit(2); }
// A few at a time: each is its own directory, and npm's cache takes several at once. One's output is printed whole when it ends.
const waiting = [...ids], failed = [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let id; (id = waiting.shift());) {
    const npm = spawn('npm', ['ci', '--omit=dev', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund'], { cwd: join(plugins, id), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [npm.stdout, npm.stderr]) stream.setEncoding('utf8').on('data', text => { output += text; });
    const [code] = await once(npm, 'close').catch(error => { output += error.message; return [error.code]; });
    console.log(`plugins/${id}: npm ci${code === 0 ? '' : `（退出码 ${code}）`}\n${output.trimEnd()}`);
    if (code !== 0) failed.push(id);
  }
}));
// Not process.exit: the output above may still be on its way to a pipe.
if (failed.length) { console.error(`没装上：${failed.join('、')}`); process.exitCode = 1; }

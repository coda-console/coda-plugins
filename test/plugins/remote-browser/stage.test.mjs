// 联调台半路没开成时自己收干净。单独一个文件：受控端一个进程里只有一份。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, skip } from './stage.mjs';

test('联调台半路没开成：端口、进程、临时目录都不留', { skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rb-stage-')), was = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => { if (was === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = was; rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const left = () => [readdirSync(dir).filter(name => name.startsWith('remote-browser-')), execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n').filter(line => line.includes(`--user-data-dir=${dir}`))];
  const taken = createServer().listen(0, '127.0.0.1');
  await once(taken, 'listening');
  const { port } = taken.address();
  await assert.rejects(open({ pages: {}, port }), { code: 'EADDRINUSE' });
  assert.deepEqual(left(), [[], []]);
  await new Promise(resolve => taken.close(resolve));
  // 浏览器已经在开了才失败。
  await assert.rejects(open({ pages: {}, port, starts: 300 }), /启动时的检查/);
  assert.deepEqual(left(), [[], []]);
  const again = createServer().listen(port, '127.0.0.1');
  await once(again, 'listening');
  again.close();
});

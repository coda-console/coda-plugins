// 联调台的启动和清理。单独一个文件：受控端一个进程里只有一份。
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cdp } from '../../../plugins/remote-browser/lib/cdp.mjs';
import { client } from './fake.mjs';
import { browsers, open, skip } from './stage.mjs';

test('自检跨过 20 秒，等试开的浏览器退出后仍能连接', { skip }, async t => {
  // 只拨动墙钟，Chrome 和单次 CDP 命令的计时器照常跑。
  const { send } = Cdp.prototype, now = Date.now;
  const clock = t.mock.method(Date, 'now', () => now() - 21_000);
  t.mock.method(Cdp.prototype, 'send', function (...args) {
    clock.mock.restore();
    return send.apply(this, args);
  }, { times: 1 });
  const stage = await open({ pages: {} });
  t.after(() => stage.close());
  assert.equal(Date.now, now);
  const { status, body } = await client(stage.remote).connect();
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(stage.leftovers, []);
});

test('联调台半路没开成：端口、进程、临时目录都不留', { skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rb-stage-')), was = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => { if (was === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = was; rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const left = () => [readdirSync(dir).filter(name => name.startsWith('remote-browser-')), browsers().filter(line => line.includes(`--user-data-dir=${dir}`))];
  const taken = createServer().listen(0, '127.0.0.1');
  await once(taken, 'listening');
  const { port } = taken.address();
  await assert.rejects(open({ pages: {}, port }), { code: 'EADDRINUSE' });
  assert.deepEqual(left(), [[], []]);
  await new Promise(resolve => taken.close(resolve));
  // 操作用的浏览器已经在开了，拼联调地址时失败。
  t.mock.method(Server.prototype, 'address', () => {
    assert.notDeepEqual(left()[1], []);
    throw new Error('取不到联调地址');
  }, { times: 1 });
  await assert.rejects(open({ pages: {}, port }), /取不到联调地址/);
  assert.deepEqual(left(), [[], []]);
  const again = createServer().listen(port, '127.0.0.1');
  await once(again, 'listening');
  again.close();
});

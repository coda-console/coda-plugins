import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { status } from '../../../plugins/gemini-bridge/scripts/status.mjs';

test('关闭时不探测，托管优先且不把占用端口的普通服务当作自己的网关', async () => {
  assert.match(await status({}, () => assert.fail()), /未启用/);
  const settings = { 'gemini-bridge.managed': true, 'gemini-bridge.enabled': true, 'gemini-bridge.port': 1234 };
  const data = { connected: true, busy: false };
  assert.match(await status(settings, () => data), /占用/);
  const query = port => { assert.equal(port, 3182); return { ...data, codaManaged: true }; };
  assert.match(await status(settings, query), /空闲/);
  data.busy = true;
  assert.match(await status(settings, query), /正在生成/);
  data.connected = false;
  assert.match(await status(settings, query), /临时聊天/);
  assert.match(await status(settings, () => { throw new Error('details'); }), /未响应/);
});

test('外置状态仅读回环 health，不跟随重定向', async t => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.url);
    if (calls.length === 1) res.end('{"connected":true,"busy":false}');
    else res.writeHead(302, { location: '/other' }).end();
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const settings = { 'gemini-bridge.enabled': true, 'gemini-bridge.port': server.address().port };
  assert.match(await status(settings), /外置网页已连接/);
  assert.match(await status(settings), /不匹配/);
  assert.deepEqual(calls, ['/health', '/health']);
});

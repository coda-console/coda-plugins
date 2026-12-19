import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import manifest from '../../../plugins/gemini-bridge/package.json' with { type: 'json' };
import { activate, deactivate } from '../../../plugins/gemini-bridge/main.mjs';
import { installation } from '../../../plugins/gemini-bridge/scripts/connection.mjs';
import { prepare, revision } from '../../../plugins/gemini-bridge/scripts/source.mjs';

test('安装仅下载固定提交，不接受跳转或校验失败的网页桥', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(prepare(dir, async (url, opts) => {
    assert.equal(url, 'https://raw.githubusercontent.com/ChuTM/gemini-bridge/' + revision + '/server.js');
    assert.equal(opts.redirect, 'error');
    return new Response('not the pinned source');
  }), /校验/);
  assert.deepEqual(await readdir(dir), []);
});

function fakeChild() {
  const exit = Promise.withResolvers();
  return {
    exited: exit.promise, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { this.stdout.end(); this.stderr.end(); exit.resolve({ code: 1 }); },
  };
}

test('托管插件换代不撤销自动连接，关闭托管再启用需要重新配对', async t => {
  const state = await mkdtemp(join(tmpdir(), 'managed-binding-'));
  let change;
  const on = { 'gemini-bridge.managed': true };
  const coda = {
    plugin: { state }, spawn: fakeChild,
    settings: { get: async () => on, onChange(cb) { change = cb; return { dispose() {} }; } },
    modelServices: { registerLocal() { return { dispose() {} }; } },
  };
  t.after(async () => { await deactivate(); await rm(state, { recursive: true, force: true }); });
  await activate(coda);
  const first = await installation(state);
  await deactivate();
  await activate(coda);
  assert.equal(await installation(state), first);
  await change({ 'gemini-bridge.managed': false });
  await change(on);
  assert.notEqual(await installation(state), first);
});

test('托管模式优先，异常退出后恢复，切回外置或停用后不再重启', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  let change;
  const urls = new Map();
  const settings = { 'gemini-bridge.managed': true, 'gemini-bridge.enabled': true };
  const coda = {
    spawn(command, args) {
      assert.equal(command, process.execPath);
      assert.ok(args[0].endsWith('/scripts/gateway.mjs'));
      const child = fakeChild();
      children.push(child);
      return child;
    },
    settings: { get: async () => settings, onChange(cb) { change = cb; return { dispose() {} }; } },
    modelServices: { registerLocal(id, data) { urls.set(id, data.url); return { dispose() { urls.delete(id); } }; } },
  };
  t.after(deactivate);
  await activate(coda);
  assert.equal(children.length, 1);
  const managed = urls.get('openai');
  const owner = urls.get('webchat');
  assert.equal(manifest.contributes.modelProviders.find(p => p.id === 'webchat').ownerOnly, true);
  assert.equal(manifest.contributes.modelProviders.find(p => p.id === 'webchat').scope, 'local');
  assert.equal(manifest.contributes.modelProviders.find(p => p.id === 'openai').ownerOnly, undefined);
  assert.equal(new URL(owner).origin, new URL(managed).origin);
  assert.match(new URL(owner).pathname, /^\/webchat\/[a-f0-9-]{36}\/v1$/);
  assert.notEqual(owner.split('/').at(-2), managed.split('/').at(-2));
  // 尚未收到本轮的就绪信号时，不直接连端口上可能存在的其他服务。
  for (const url of urls.values()) assert.equal((await fetch(url + '/models')).status, 503);
  children[0].stdout.write('/' + randomUUID() + '\n');
  await change(settings);
  assert.equal(children.length, 1);
  children[0].kill();
  await children[0].exited;
  t.mock.timers.tick(1000);
  assert.equal(children.length, 2);
  assert.equal(urls.get('openai'), managed);
  assert.equal(urls.get('webchat'), owner);
  await change({ 'gemini-bridge.enabled': true });
  assert.notEqual(urls.get('openai'), managed);
  assert.equal(urls.has('webchat'), false);
  assert.ok(children[1].stdout.writableEnded);
  await change({});
  assert.equal(urls.size, 0);
  t.mock.timers.tick(60_000);
  assert.equal(children.length, 2);
});

test('准备过程中停用，迟到的子进程随即退出', async t => {
  const spawn = Promise.withResolvers();
  const child = fakeChild();
  await activate({
    settings: { onChange() { return { dispose() {} }; }, get: async () => ({ 'gemini-bridge.managed': true }) },
    modelServices: { registerLocal() { return { dispose() {} }; } },
    spawn: () => spawn.promise,
  });
  t.after(deactivate);
  const closing = deactivate();
  spawn.resolve(child);
  await closing;
  assert.ok(child.stdout.writableEnded);
});

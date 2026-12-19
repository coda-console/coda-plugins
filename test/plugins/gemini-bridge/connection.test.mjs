import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { forgetInstallation, installation, poll } from '../../../plugins/gemini-bridge/scripts/connection.mjs';
import { Turns } from '../../../plugins/gemini-bridge/scripts/turn.mjs';

test('重启保留本机安装标识，显式关闭托管后作废，损坏时不能默认为已配对', async t => {
  const root = await mkdtemp(join(tmpdir(), 'managed-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initial = await installation(root);
  const file = join(root, 'auto-connect-id');
  assert.ok(initial);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await installation(root), initial);
  await forgetInstallation(root);
  assert.notEqual(await installation(root), initial);
  await writeFile(file, '-'.repeat(36));
  assert.equal(await installation(root), undefined);
});

function fixture() {
  const site = randomUUID(), epoch = randomUUID(), tab = randomUUID();
  const params = { tab, top: '1', href: 'https://gemini.google.com/u/2/app',
    coda: '2', models: '1', reply: '1', claim: '1', epoch };
  const bridge = {
    commands: [], tab() { return this.page; }, busy() { return !!this.processing; },
    touch(page) { this.page = page; }, take() { return this.commands.splice(0); },
  };
  const get = patch => poll(bridge, new URLSearchParams({ ...params, ...patch }), site, epoch);
  return { bridge, site, get, params };
}

test('同一时刻只允许一个页面，旧手动脚本、不同账号、未登记的轮询都不能顶掉连接或领取指令', () => {
  const { bridge, site, get, params } = fixture();
  const next = randomUUID();
  assert.deepEqual(get(), { connected: true, site });
  bridge.commands.push({ id: 1 });
  const original = bridge.tab();
  for (const patch of [{ tab: next }, { href: 'https://gemini.google.com/app' }, { coda: '1' },
    { tab: next, coda: '1' }, { tab: next, claim: '0' }]) {
    assert.deepEqual(get(patch), { replaced: true });
    assert.equal(bridge.tab(), original);
  }
  assert.deepEqual(get(), { connected: true, site });
  assert.deepEqual(get({ claim: '0' }), { commands: [{ id: 1 }], site });
  assert.deepEqual(get({ claim: '0' }), {});
  const accept = (tabId, href) => {
    let status = 0;
    new Turns().accept({ body: { behaviour: 'disconnect', tabId, href } },
      { sendStatus(code) { status = code; } }, () => { status = 204; }, original);
    return status;
  };
  assert.equal(accept(next, params.href), 403);
  assert.equal(accept(params.tab, 'https://gemini.google.com/app'), 403);
  assert.equal(accept(params.tab, params.href), 204);
});

test('新进程、过期和在途失联都不能凭旧轮询取得下一条命令，手动连接也必须显式登记', () => {
  const { bridge, get } = fixture();
  for (const patch of [{ top: '0' }, { tab: '' }, { claim: '' }, { models: '0' }, { reply: '0' },
    { href: 'https://gemini.google.com/app/old' }, { href: 'https://example.test/app' }])
    assert.equal(get(patch), undefined);
  bridge.commands.push({ id: 1 });
  assert.deepEqual(get({ epoch: randomUUID() }), { reconnect: true });
  assert.deepEqual(get({ claim: '0' }), { reconnect: true });
  bridge.processing = true;
  assert.deepEqual(get(), { interrupted: true });
  assert.deepEqual(get({ coda: '1' }), { replaced: true });
  assert.equal(bridge.tab(), undefined);
  assert.equal(bridge.commands.length, 1);
  bridge.processing = false;
  bridge.commands.length = 0;
  assert.deepEqual(get({ coda: '1', claim: '0' }), { replaced: true });
  assert.deepEqual(get({ coda: '1' }), {});
  assert.deepEqual(get(), { replaced: true });
});

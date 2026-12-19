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

for (const [command, code, message] of [
  ['new_chat', 'selection_failed_before_send', '网页选档失败'],
  ['start_completion', 'selection_failed_before_send', '网页选档失败'],
  ['start_completion', 'input_truncated_before_send', '网页输入被截断'],
  ['start_completion', 'input_mismatch_before_send', '网页输入不一致'],
]) test(command + ' 仅原页面当前未确认指令能回报' + message, () => {
  const tab = { id: randomUUID(), href: 'https://gemini.google.com/app' };
  const turns = new Turns();
  const pending = new Map();
  const rejected = [];
  const start = id => {
    turns.command(command, id, tab);
    pending.set(id, { reject: error => rejected.push(turns.errorFrame(error)) });
  };
  const post = (patch, page = tab) => {
    const body = { behaviour: 'error', command, id: 10, code, message: 'private',
      tabId: tab.id, href: tab.href, ...patch };
    const res = { sendStatus: status => status, status: status => ({ json: () => status }) };
    return turns.accept({ body }, res, () => {
      if (body.behaviour === 'ack') pending.delete(body.id);
      if (body.behaviour === 'error') assert.equal(body.message, 'Coda browser action failed');
    }, page, pending);
  };
  start(9);
  start(10);
  assert.equal(post({ tabId: randomUUID() }), 403);
  assert.equal(post({ href: 'https://gemini.google.com/u/1/app' }), 403);
  assert.equal(post({}, { ...tab }), 409);
  assert.equal(post({ command: 'prompt' }), 409);
  assert.equal(post({ command: command === 'new_chat' ? 'start_completion' : 'new_chat' }), 409);
  assert.equal(post({ id: 9 }), 409);
  if (command === 'new_chat') assert.equal(post({ code: 'input_mismatch_before_send' }), 409);
  assert.deepEqual(rejected, []);
  assert.equal(post({ returningTools: true }), 204);
  assert.deepEqual([...pending.keys()], [9]);
  assert.equal(post({}), 409);
  assert.deepEqual(rejected, [{ type: 'bridge_error', message, code }]);
  assert.equal(turns.errorFrame(Error(message)).code, undefined);
  if (code.startsWith('input_')) {
    start(15);
    pending.set(15, { reject: error => assert.equal(turns.errorFrame(error, true).code, 'tool_' + code) });
    assert.equal(post({ id: 15 }), 204);
  }
  start(11);
  post({ id: 11, behaviour: 'ack' });
  assert.equal(post({ id: 11 }), 409);
  for (const behaviour of ['message_stream', 'message_completed']) {
    start(12);
    const result = post({ id: 12, behaviour });
    if (command === 'new_chat') assert.equal(result, 409);
    else assert.equal(post({ id: 12 }), 409);
  }
  start(12);
  turns.command('stop_response', 13);
  assert.equal(post({ id: 12 }), 409);
  start(14);
  post({ id: 14, code: undefined, message: command + ': ' + code });
  assert.equal(rejected.length, 1);
});

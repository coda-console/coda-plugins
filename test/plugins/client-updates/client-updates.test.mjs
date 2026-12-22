import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { activate } from '../../../plugins/client-updates/main.mjs';
import manifest from '../../../plugins/client-updates/package.json' with { type: 'json' };

const [protocol] = manifest.contributes.protocols, kind = protocol.name;
const step = { machine: TEST_OWNER, plugin: manifest.id, parent: { kind: 'coda/workflow-run@1', id: 'run' } };
const native = { machine: TEST_OWNER, source: 'native', principal: { subject: 'owner', owner: true } };
const input = { key: 'a'.repeat(32), version: '1.2.3', build: '164.10193.1', commit: 'b'.repeat(40) };
const client = { clientId: 'mac', name: 'MacBook', version: '1.2.2', build: '164.10192' };
const bytes = '0123456789';

async function setup(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'updates-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, 'cache'), state = join(root, 'state'), dir = join(state, 'packages');
  const path = join(cache, input.key, 'Coda-preview.zip');
  await mkdir(join(cache, input.key), { recursive: true });
  await writeFile(path, bytes);
  let time = 1000;
  const verify = async zip => {
    assert.ok(zip.startsWith(dir + '/stage-'));
    if (await readFile(zip, 'utf8') === 'bad') throw new Error('签名无效');
    return input;
  };
  const host = createMockCoda({ plugin: { id: manifest.id, state, protocols: [protocol] } });
  const start = () => activate(host.coda, { cache, now: () => time, verify });
  await start();
  const read = () => host.self('target');
  const record = { kind, id: (await read()).id };
  const call = (op, value, caller) => host.call(record, op, value, { caller });
  const publish = (params = {}) => call('publish', { ...input, ...params }, step);
  const report = (action, sequence, fields) => call('report-installed', { ...client, action, sequence, ...fields }, native);
  const issue = sequence => call('authorize-download', { clientId: client.clientId, sequence }, native);
  const get = ({ token, sequence, sha256, clientId = 'mac' }, headers, caller) => {
    const query = new URLSearchParams({ clientId, sequence, sha256 });
    return host.stream(record, 'package', new Request('http://stream/?' + query, {
      headers: { Accept: 'application/zip; ticket=' + token, ...headers },
    }), { caller });
  };
  return { host, start, read, call, publish, report, get, issue, path, dir, state, tick: delta => time += delta };
}

test('发布只有只读检查 current 一条入口，默认错误结束', async () => {
  const workflow = async name => {
    const path = new URL('../../../plugins/client-updates/.coda/capabilities/' + name + '.bpmn', import.meta.url);
    const { root } = await readWorkflow(await readFile(path, 'utf8'), name);
    return root.rootElements[0].flowElements;
  };
  const nodes = await workflow('publish-client');
  const { check, checked, refused, publish } = Object.fromEntries(nodes.map(n => [n.id, n]));
  assert.equal(check.action, 'check-setting');
  assert.deepEqual(check.extensionElements.values.map(p => [p.name, p.value]), [['plugin', 'client-updates']]);
  assert.equal(checked.$type, 'bpmn:ExclusiveGateway');
  assert.equal(checked.default.id, 'deny');
  assert.deepEqual(nodes.filter(n => n.sourceRef).map(n => [n.id, n.sourceRef.id, n.targetRef.id, n.conditionExpression?.body ?? '']), [
    ['to-check', 'start', 'check', ''], ['to-checked', 'check', 'checked', ''], ['deny', 'checked', 'refused', ''],
    ['allow', 'checked', 'publish', '=check.result = "current"'], ['published', 'publish', 'end', ''],
  ]);
  assert.equal(refused.eventDefinitions[0].$type, 'bpmn:ErrorEventDefinition');
  assert.match(refused.status, /check.reason/);
  assert.match(publish.script, /step.mjs" publish/);
  assert.deepEqual((await workflow('client-target')).filter(n => n.script).map(n => n.script), ['node "$CODA_PLUGIN_PATH/step.mjs" read']);
  assert.deepEqual(Object.values(protocol.resourceCapabilities).flatMap(c => c.operations), ['authorize-download', 'report-installed']);
  assert.equal(protocol.permissions, undefined);
  assert.equal(protocol.friendCapabilities, undefined);
});

test('只允许本插件流程发布，只有本机已验机主原生客户端能领凭据和回报', async t => {
  const { call, read } = await setup(t);
  for (const caller of [undefined, { ...native, principal: { owner: false, subject: 'guest' } },
    { ...native, source: 'page' }, { ...native, friend: {} }, { ...native, delegatedFriend: {} },
    { ...native, machine: 'other' }, { ...native, source: undefined }, { ...step, plugin: 'other' },
    { ...step, source: 'page' }, { ...step, parent: { kind: 'coda/thread@1', id: 'session' } },
    { ...step, principal: { owner: false } }, { ...step, machine: 'other' }, { ...step, parent: null }, native, step]) {
    if (caller !== step) await assert.rejects(call('publish', input, caller), { code: 'forbidden' });
    if (caller === native) continue;
    await assert.rejects(call('authorize-download', { clientId: 'mac', sequence: 1 }, caller), { code: 'forbidden' });
    await assert.rejects(call('report-installed', { ...client, sequence: 0, action: 'follow' }, caller), { code: 'forbidden' });
  }
  assert.equal((await read()).target, null);
});

test('同摘要不换目标，同毫秒、时钟回退、状态目录重建仍递增', async t => {
  const { host, start, read, publish, path, tick, state, dir } = await setup(t);
  const first = await publish();
  assert.deepEqual(first, { sequence: 1000, sha256: createHash('sha256').update(bytes).digest('hex') });
  assert.deepEqual(await publish({ commit: 'other' }), first);
  assert.equal((await read()).target.commit, input.commit);
  await writeFile(path, 'second');
  assert.equal((await publish()).sequence, 1001);
  host.close();
  await rm(state, { recursive: true });
  await start();
  assert.equal((await read()).target.sequence, 1001);
  tick(-100);
  await writeFile(path, 'rebuilt');
  assert.equal((await publish()).sequence, 1002);
  tick(1000);
  await writeFile(path, 'new');
  assert.equal((await publish()).sequence, 1900);
  assert.deepEqual((await readdir(dir)).sort(), ['1002.zip', '1900.zip']);
});

test('签名、版本、构建、写记录失败均保留原目标与原包', async t => {
  const { host, publish, read, path, dir } = await setup(t);
  await publish();
  const before = await read();
  await writeFile(path, 'bad');
  await assert.rejects(publish(), /签名/);
  await writeFile(path, 'second');
  await assert.rejects(publish({ version: 'other' }), /版本/);
  await assert.rejects(publish({ build: '164.10193' }), /构建/);
  host.coda.put = async () => { throw new Error('写入失败'); };
  await assert.rejects(publish(), /写入失败/);
  assert.deepEqual(await read(), before);
  assert.deepEqual(await readdir(dir), ['1000.zip']);
  assert.equal(await readFile(join(dir, '1000.zip'), 'utf8'), bytes);
});

test('拒绝越界、非小写键及包文件、目录符号链接', async t => {
  const { publish, path, read } = await setup(t);
  for (const key of ['../' + input.key, input.key.toUpperCase(), input.key.slice(1)])
    await assert.rejects(publish({ key }), { code: 'invalid_input' });
  for (const entry of [path, join(path, '..')]) {
    await rename(entry, entry + '.real');
    await symlink(entry + '.real', entry);
    await assert.rejects(publish(), /符号链接/);
    await rm(entry);
    await rename(entry + '.real', entry);
  }
  assert.equal((await read()).target, null);
});

test('凭据校验、过期、目标更换和打开中的文件', async t => {
  const { publish, issue, get, tick, path, read, dir } = await setup(t);
  await assert.rejects(issue(1), { code: 'conflict' });
  const large = bytes.repeat(100_000);
  await writeFile(path, large);
  const first = await publish(), ticket = { ...first, ...await issue(first.sequence) };
  assert.ok(!JSON.stringify(await read()).includes(ticket.token));
  for (const mismatch of [{ token: 'bad' }, { sequence: 1 }, { clientId: 'other' }, { sha256: '0'.repeat(64) }])
    assert.equal((await get({ ...ticket, ...mismatch })).status, 403);
  for (const caller of [{ plugin: 'other' }, { friend: {} }, { principal: { owner: false } }])
    assert.equal((await get(ticket, {}, caller)).status, 403);
  tick(300_000);
  assert.equal((await get(ticket)).status, 403);
  const valid = { ...first, ...await issue(first.sequence) }, opened = await get(valid);
  await writeFile(path, 'second');
  const second = await publish();
  assert.equal((await get(valid)).status, 409);
  await assert.rejects(issue(first.sequence), { code: 'conflict' });
  await writeFile(path, 'third');
  const third = await publish();
  assert.deepEqual((await readdir(dir)).sort(), [second.sequence + '.zip', third.sequence + '.zip']);
  assert.equal(await opened.text(), large);
});

test('同一凭据整包及单段续传，If-Range 不符给完整包', async t => {
  const { publish, get, issue } = await setup(t);
  const target = await publish(), ticket = { ...target, ...await issue(target.sequence) };
  const full = await get(ticket), etag = full.headers.get('etag');
  assert.equal(full.status, 200);
  assert.equal(etag, '"' + target.sha256 + '"');
  assert.equal(await full.text(), bytes);
  for (const [range, start, end] of [['0-2', 0, 2], ['3-4', 3, 4], ['7-', 7, 9], ['-2', 8, 9], ['9-99', 9, 9]]) {
    const response = await get(ticket, { Range: 'bytes=' + range, 'If-Range': etag });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes ' + start + '-' + end + '/10');
    assert.equal(response.headers.get('etag'), etag);
    assert.equal(await response.text(), bytes.slice(start, end + 1));
  }
  for (const range of ['10-', '-0', '3-2', '0-1,3-4']) {
    const response = await get(ticket, { Range: 'bytes=' + range });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), 'bytes */10');
  }
  const reset = await get(ticket, { Range: 'bytes=2-', 'If-Range': '"old"' });
  assert.equal(reset.status, 200);
  assert.equal(await reset.text(), bytes);
});

test('跟随、失败、重试、安装和停止，旧回报不覆盖新目标', async t => {
  const { publish, read, report, tick, path } = await setup(t);
  await report('follow', 0);
  const { sequence } = await publish();
  assert.equal((await read()).clients[0].state, 'waiting');
  await assert.rejects(report('installed', sequence, { version: input.version }), { code: 'conflict' });
  await assert.rejects(report('installed', sequence, { build: input.build }), { code: 'conflict' });
  await assert.rejects(report('failed', sequence), { code: 'invalid_input' });
  await report('failed', sequence, { reason: '无法启动' });
  const failed = await read();
  assert.equal(failed.clients[0].reason, '无法启动');
  tick(10);
  await report('failed', sequence, { reason: '无法启动' });
  assert.deepEqual(await read(), failed);
  await report('installed', sequence, { version: input.version, build: input.build });
  assert.equal((await read()).clients[0].state, 'installed');
  await writeFile(path, 'second');
  const next = await publish(), before = await read();
  assert.equal(before.clients[0].sequence, next.sequence);
  assert.equal(before.clients[0].state, 'waiting');
  for (const action of ['follow', 'installed', 'failed', 'stop'])
    assert.deepEqual(await report(action, sequence), { accepted: false });
  assert.deepEqual(await read(), before);
  for (let i = 0; i < 2; i++) assert.deepEqual(await report('stop', next.sequence), { accepted: true });
  assert.deepEqual((await read()).clients, []);
});

test('流程脚本按本机记录 ID 发布，查询输出保留 JSON 和原始构建号', async t => {
  const root = await mkdtemp(join(tmpdir(), 'updates-step-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../../../plugins/client-updates/step.mjs', import.meta.url));
  const target = { version: input.version, build: input.build, sequence: 1000, sha256: 'c'.repeat(64) };
  const clients = [{ ...client, reason: '第一行\n第二行' }];
  await writeFile(join(root, 'coda'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
if (args[0] === 'self') {
  assert.deepEqual(args, ['self', 'target']);
  console.log(JSON.stringify({ id: 'local-id', target: ${JSON.stringify(target)}, clients: ${JSON.stringify(clients)} }));
} else {
  assert.deepEqual(args, ['call', '${kind}', 'local-id', 'publish', process.env.PAYLOAD]);
  console.log(JSON.stringify({ sequence: 1000, sha256: '${target.sha256}' }));
}`, { mode: 0o700 });
  for (const action of ['publish', 'read']) {
    const output = join(root, action);
    execFileSync(process.execPath, [script, action], {
      env: { PATH: root + ':' + process.env.PATH, PAYLOAD: JSON.stringify(input), GITHUB_OUTPUT: output },
    });
    assert.equal(await readFile(output, 'utf8'), action === 'publish'
      ? 'sequence=1000\nsha256=' + target.sha256 + '\n'
      : 'target=' + JSON.stringify(target) + '\nclients=' + JSON.stringify(clients) + '\n');
  }
});

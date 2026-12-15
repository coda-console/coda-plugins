import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import { ownedProtocolsProblem } from '@coda-console/protocol/protocol';
import { manifestProblem, workEnvironmentBlueprintProblem } from '@coda-console/protocol/validate';
import { createMockCoda } from '../../helpers/mock-coda.mjs';
import { activate } from '../../../plugins/eggclaw-label/main.mjs';
import manifest from '../../../plugins/eggclaw-label/package.json' with { type: 'json' };
import { activate as isolate } from '../../fixtures/hosted-isolated/main.mjs';
import isolated from '../../fixtures/hosted-isolated/package.json' with { type: 'json' };

const dataset = 'eggclaw-label/dataset@1';
const mark = 'eggclaw-label/mark@1';
const key = digit => 'ed25519:' + digit.repeat(64);
const owner = { subject: key('a'), owner: true };
const b1 = { subject: key('1'), owner: false, hosted: true };
const b2 = { subject: key('2'), owner: false, hosted: true };
const denied = { code: 'forbidden' };
const invalid = { code: 'invalid_input' };

async function start(pkg = manifest, load = activate) {
  const plugin = { id: pkg.id, protocols: pkg.contributes.protocols };
  const host = createMockCoda({ plugin });
  const register = mock.method(host.coda.views, 'register');
  await load(host.coda);
  const kind = plugin.protocols[0].name;
  const [{ id }] = await host.coda.list(kind);
  const call = (principal, operation, input) => host.call({ kind, id }, operation, input, { caller: { principal } });
  return {
    ...host, as: call, register,
    tasks: async principal => (await call(principal, 'my-tasks', {})).items,
    set: (principal, label, itemId = 'rain') => call(principal, 'set-label', { itemId, label }),
  };
}

test('配方只授予题面上的两个操作，页面和会话没有 mark 的原始读权限', async () => {
  assert.equal(ownedProtocolsProblem(manifest), null);
  const readme = readFileSync(new URL('../../../plugins/eggclaw-label/README.md', import.meta.url), 'utf8');
  const recipe = JSON.parse(readme.split('```json')[1].split('```')[0]);
  assert.equal(workEnvironmentBlueprintProblem(recipe), null);
  assert.deepEqual(recipe.slots ?? [], []);
  const operations = ['my-tasks', 'set-label'];
  assert.deepEqual(recipe.plugins, [{
    plugin: manifest.id, source: { kind: 'npm', package: manifest.name, version: manifest.version },
    grants: operations.map(operation => ({ protocol: dataset, operation })),
  }]);
  assert.equal(manifest.coda.hosting, 'shared-v1');
  assert.deepEqual(manifest.uses, { [dataset]: ['labels'] });
  const [questions, marks] = manifest.contributes.protocols;
  assert.deepEqual(questions.resource.columns, ['title']);
  assert.ok(questions.spec.required.includes('title'));
  assert.deepEqual(questions.spec.properties.title, { type: 'string', minLength: 1 });
  assert.deepEqual(questions.permissions.labels.operations, operations);
  assert.equal(questions.operations['my-tasks'].safe, true);
  assert.deepEqual(marks.operations, {});
  assert.equal(marks.permissions, undefined);
  const host = await start();
  const [viewId, view] = host.register.mock.calls[0].arguments;
  assert.equal(viewId, 'labels');
  assert.equal(typeof view.open, 'function');
  assert.deepEqual(host.registered(), { operations: operations.map(op => dataset + '/' + op), streams: [] });
  await host.set(b1, 'yes');
  const [other] = await host.coda.list(mark);
  await assert.rejects(host.as(b2, 'my-tasks', { id: other.id }), invalid);
  // mock-coda 只提供模块接口，在页面边界按清单的 uses 和 read 判定。
  async function pageGet(kind, id) {
    const definition = manifest.contributes.protocols.find(p => p.name === kind);
    if (!manifest.uses[kind]?.some(group => definition.permissions[group].read))
      throw host.coda.error('forbidden', '没有记录读权限');
    return host.coda.get({ kind, id });
  }
  const [publicRow] = await host.coda.list(dataset);
  assert.deepEqual(await pageGet(dataset, publicRow.id), publicRow);
  await assert.rejects(pageGet(mark, other.id), denied);
  await assert.rejects(host.call({ kind: dataset, id: other.id }, 'my-tasks', {}, { caller: { principal: b2 } }), denied);
});

test('B1、B2 与机主共享两题，交错写同题、改答、重启仍各自独立', async () => {
  const host = await start();
  const questions = await host.tasks(b1);
  assert.deepEqual(questions.map(item => [item.itemId, item.label]), [['rain', null], ['book', null]]);
  assert.deepEqual(await host.tasks(b2), questions);
  assert.deepEqual(await host.set(b1, 'no'), { itemId: 'rain', label: 'no' });
  assert.deepEqual(await host.tasks(b2), questions);
  await Promise.all([host.set(b1, 'yes'), host.set(b2, 'no'), host.set(owner, 'yes', 'book')]);
  async function check() {
    const answers = await Promise.all([b2, owner, b1, b2].map(host.tasks));
    assert.deepEqual(answers.map(items => items.map(i => i.label)), [['no', null], [null, 'yes'], ['yes', null], ['no', null]]);
    const [row] = await host.coda.list(dataset);
    assert.equal(row.key, 'public');
    assert.deepEqual(row.spec, { title: '共同题面', items: questions.map(({ itemId, text }) => ({ itemId, text })) });
    assert.deepEqual(row.status, {});
    const marks = await host.coda.list(mark);
    assert.equal(marks.length, 3);
    for (const { key, spec, status } of marks) {
      assert.equal(key, createHash('sha256').update(JSON.stringify([spec.subject, spec.itemId])).digest('hex'));
      assert.deepEqual(status, {});
    }
  }
  await check();
  host.close();
  const restarted = await import('../../../plugins/eggclaw-label/main.mjs?restart');
  await restarted.activate(host.coda);
  await check();
});

test('拒绝冒名、缺人证、旧访客、越界题号和无效答案，不落标注', async () => {
  const host = await start();
  for (const principal of [undefined, { subject: b1.subject, owner: false }, { ...b1, subject: 'fake' }, { ...owner, hosted: true }]) {
    await assert.rejects(host.tasks(principal), denied);
    await assert.rejects(host.set(principal, 'yes'), denied);
  }
  await assert.rejects(host.as(b1, 'my-tasks', { subject: b2.subject }), invalid);
  await assert.rejects(host.as(b1, 'set-label', { subject: b2.subject, itemId: 'rain', label: 'yes' }), invalid);
  await assert.rejects(host.set(b1, 'yes', 'unknown'), invalid);
  await assert.rejects(host.set(b1, 'maybe'), invalid);
  assert.deepEqual(await host.coda.list(mark), []);
});

test('等待题面时换人或撤去身份，写前拒绝', async () => {
  const host = await start();
  for (const next of [b2, undefined]) {
    const caller = { principal: b1 };
    const [{ id }] = await host.coda.list(dataset);
    const write = host.call({ kind: dataset, id }, 'set-label', { itemId: 'rain', label: 'yes' }, { caller });
    caller.principal = next;
    await assert.rejects(write, denied);
  }
  assert.deepEqual(await host.coda.list(mark), []);
});

test('错误缓存把 B2 的答案挂在 B1 的键下，拒绝通过查询回传', async () => {
  const host = await start();
  await host.set(b1, 'yes');
  const [{ id }] = await host.coda.list(mark);
  host.amend(mark, id, spec => { spec.subject = b2.subject; });
  await assert.rejects(host.tasks(b1), denied);
  assert.equal((await host.tasks(b2))[0].label, null);
});

test('isolated-v1 两个分区同键存取，错投分区、冒名、丢失主体都拒绝', async () => {
  assert.equal(manifestProblem(isolated), null);
  assert.equal(ownedProtocolsProblem(isolated), null);
  assert.equal(isolated.coda.hosting, 'isolated-v1');
  const [first, second] = await Promise.all([start(isolated, isolate), start(isolated, isolate)]);
  await Promise.all([first.as(b1, 'write', { text: '甲' }), second.as(b2, 'write', { text: '乙' })]);
  const kind = isolated.contributes.protocols[0].name;
  for (const [host, me, other, text] of [[first, b1, b2, '甲'], [second, b2, b1, '乙']]) {
    assert.deepEqual((await host.coda.list(kind)).map(row => row.key), ['same']);
    await assert.rejects(host.as(other, 'read', {}), denied);
    await assert.rejects(host.as(other, 'write', { text: '覆盖' }), denied);
    await assert.rejects(host.as(undefined, 'read', {}), denied);
    await assert.rejects(host.as(me, 'read', { subject: other.subject }), invalid);
    host.close();
    await isolate(host.coda);
    assert.equal(await host.as(me, 'read', {}), text);
  }
});

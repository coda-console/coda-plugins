// 更新：目标机一侧的两个操作（lib/update.mjs）与发起一侧的流程步骤（scripts/update-machine.mjs）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { update, updates } from '../../../plugins/remote-exec/lib/update.mjs';
import { cardFields, explained, findMachine, planOf, settled, shownVersion } from '../../../plugins/remote-exec/scripts/update-machine.mjs';
import { failureOf } from '../../../plugins/remote-exec/scripts/step.mjs';
import { pluginDir } from '../plugin.mjs';
import { setup } from './support.mjs';

const ID = '11111111-2222-4333-8444-555555555555', MACHINE = 'coda/machine@1';
const from = plugin => ({ id: 'call-1', caller: { machine: 'm-1', ...(plugin ? { plugin } : { parent: { kind: 'coda/thread@1', id: 't-1' } }) } });

// 后端那一侧换成记下调用的替身。
function target(t, answer, options) {
  const made = setup(t, options), asked = [];
  const reach = way => async (record, operation, input, extra) => { asked.push([way, record, operation, input, ...(extra ? [extra] : [])]); return answer(operation, input); };
  Object.assign(made.env, { coda: { ...made.env.coda, list: async () => [{ id: 'here' }], query: reach('query'), call: reach('call') } });
  return { ...made, asked };
}

test('只有确认流程和好友插件能查、能更新；会话与别的插件直接调用被拒，什么也没做', async t => {
  const { env, asked, lines } = target(t, () => ({ updateId: ID, state: 'running' }));
  const input = { what: 'backend', updateId: ID, to: 'v2' };
  for (const plugin of [null, 'other']) {
    await assert.rejects(update(env, input, from(plugin)), { code: 'confirmation_required', effects: 'none' });
    await assert.rejects(updates(env, {}, from(plugin)), { code: 'confirmation_required', effects: 'none' });
  }
  assert.deepEqual(asked, []);
  for (const plugin of ['remote-exec', 'friends']) await update(env, input, from(plugin));
  assert.deepEqual(asked[0], ['call', { kind: MACHINE, id: 'here' }, 'update-backend', { updateId: ID, to: 'v2' }, { id: `update:${ID}` }]);
  assert.equal(asked.length, 2);
  assert.deepEqual(lines().map(line => [line.operation, line.error ?? line.result.state]), [['update', 'confirmation_required'], ['updates', 'confirmation_required'],
    ['update', 'confirmation_required'], ['updates', 'confirmation_required'], ['update', 'running'], ['update', 'running']]);
});

test('远程执行关着时不查也不更新', async t => {
  const { env, asked } = target(t, () => ({}), { enabled: false });
  await assert.rejects(update(env, { what: 'backend', updateId: ID, to: 'v2' }, from('remote-exec')), { code: 'disabled' });
  await assert.rejects(updates(env, {}, from('friends')), { code: 'disabled' });
  assert.deepEqual(asked, []);
});

test('版本变了照后端的说法拒绝；后端和插件的参数混着给不收', async t => {
  const { env } = target(t, () => { throw Object.assign(new Error('版本变了'), { code: 'update_changed', effects: 'none' }); });
  await assert.rejects(update(env, { what: 'plugins', updateId: ID, plugins: [{ id: 'a', target: 'k' }] }, from('remote-exec')), { code: 'update_changed', effects: 'none' });
  await assert.rejects(update(env, { what: 'plugins', updateId: ID, to: 'v2' }, from('remote-exec')), { code: 'invalid_input' });
  await assert.rejects(update(env, { what: 'backend', updateId: ID, to: 'v2', plugins: [] }, from('remote-exec')), { code: 'invalid_input' });
});

test('按名字、记录 ID、地址找机器，好友的省掉尾号也认；重名不猜', () => {
  const machines = [{ id: 'a1', name: 'rig' }, { id: 'b2', name: 'mac@xt#8888', friend: true }, { id: 'c3', name: 'twin' }, { id: 'd4', name: 'twin' }];
  assert.equal(findMachine(machines, 'rig').machine.id, 'a1');
  assert.equal(findMachine(machines, 'coda://remote-0exec-1machine-21/b2').machine.id, 'b2');
  assert.equal(findMachine(machines, 'mac@xt').machine.id, 'b2');
  assert.match(findMachine(machines, 'twin').reason, /c3.*d4/);
  assert.match(findMachine(machines, 'none').reason, /没有找到/);
});

test('卡片写出从哪个版本到哪个版本，确认的就是查到的那几个；没有可更新的不出卡', () => {
  const backend = { state: 'available', channel: 'stable', from: '20261228010203-aaaaaaaaaaaa-1', to: '20261229063012-f9ae4e3f4e22-2' };
  const one = planOf('backend', { backend });
  assert.deepEqual(one.input, { to: backend.to });
  assert.match(one.pages[0], /2026-12-28 01:02（aaaaaaa） → 2026-12-29 06:30（f9ae4e3）/);
  assert.equal(planOf('backend', { backend: { state: 'current', from: 'x' } }).nothing, true);
  assert.equal(planOf('backend', { backend: { state: 'unavailable', message: '不能' } }).nothing, false);
  const plugins = [{ id: 'a', outcome: 'available', from: '1', to: '2', target: 'k' }, { id: 'b', outcome: 'up_to_date', from: '1' }, { id: 'c', outcome: 'blocked', from: '1', message: '要先升级' }];
  const many = planOf('plugins', { plugins });
  assert.deepEqual(many.input, { plugins: [{ id: 'a', target: 'k' }] });
  assert.deepEqual([many.pages, many.left], [['a  1 → 2'], 'c：要先升级']);
  assert.equal(planOf('plugins', { plugins: [plugins[1]] }).nothing, true);
  assert.equal(shownVersion('0.1'), '0.1');
});

test('要更新的每一个都完整写在卡片上：一页写不下就分页，写不进卡片的这次不更新并说明', () => {
  const many = (count, size = 23) => Array.from({ length: count }, (_, i) => ({ id: `plugin-${String(i).padStart(4, '0')}`.padEnd(39, 'x'), outcome: 'available', from: '1'.repeat(size), to: '2'.repeat(size), target: `k${i}` }));
  const shownIn = fields => fields.filter(one => one.id.startsWith('changes')).flatMap(one => one.text.split('\n'));
  for (const [plugins, all] of [[many(200), true], [many(260), false], [many(200, 400), false], [[...many(1, 9000), ...many(3)], false]]) {
    const plan = planOf('plugins', { plugins }), fields = cardFields(plan), rows = shownIn(fields);
    assert.deepEqual(plan.input.plugins.map(({ id }) => { const one = plugins.find(each => each.id === id && rows.includes(`${id}  ${each.from} → ${each.to}`)); return one?.id; }), plan.input.plugins.map(({ id }) => id), '请求里的每一个，卡片上都有完整的一行');
    assert.equal(rows.length, plan.input.plugins.length, '卡片上的也都在请求里');
    assert.equal(plan.input.plugins.length === plugins.length, all);
    if (!all) assert.match(fields.find(one => one.id === 'left').text, new RegExp(`另有 ${plugins.length - rows.length} 个.*再发起一次`));
    assert.ok(plan.input.plugins.length <= 200 && fields.length <= 12 && new Set(fields.map(one => one.id)).size === fields.length && fields.every(one => (one.text ?? '').length <= 16384));
  }
});

test('更新不了时分清是哪一样：目标机太旧、对方的好友网关太旧、授权没有包含更新', () => {
  const said = code => explained({ code, reason: '原因' }, { name: 'mac@xt', friend: true });
  assert.match(said('not_found'), /远程执行插件太旧/);
  assert.match(said('holder_outdated'), /对方的好友插件版本太旧/);
  assert.match(said('update_not_granted'), /授权没有包含更新/);
  assert.doesNotMatch(said('update_not_granted'), /太旧/);
});

test('等结局：连不上时接着等，说没有这次更新要连着几次才算，等不到就是未知', async () => {
  const follow = answers => { let now = 0; return settled(() => answers.length > 1 ? answers.shift() : answers[0], { wait: 60 * 60_000, now: () => now, pause: async ms => { now += ms; } }); };
  const at = update => ({ ok: true, value: { update } }), off = { ok: false, reason: '连不上' }, none = at({ state: 'unknown', message: '没有记录' });
  assert.equal((await follow([at({ state: 'running' }), off, off, at({ state: 'done' })])).state, 'done');
  assert.equal((await follow([none, at({ state: 'running' }), at({ state: 'failed' })])).state, 'failed');
  assert.deepEqual(await follow([none]), { state: 'unknown', message: '没有记录' });
  assert.match((await follow([off])).message, /连不上/);
});

test('命令行的失败分得出码与效果', () => {
  assert.deepEqual(failureOf('coda call：update_changed: 版本变了（effects: none）\n'), { ok: false, code: 'update_changed', reason: '版本变了', effects: 'none' });
  assert.deepEqual(failureOf('killed'), { ok: false, code: '', reason: 'killed', effects: 'unknown' });
});

test('流程的确认卡只有本人能答：字段由 coda:fields 传入，交给用户', () => {
  const flow = readFileSync(join(pluginDir('remote-exec'), '.coda/capabilities/update-machine.bpmn'), 'utf8');
  assert.match(flow, /<userTask id="ask"[^>]*coda:assignee="user"/);
  assert.match(flow, /<coda:fields value="=check\.fields"/);
  assert.equal([...flow.matchAll(/targetRef="update"/g)].length, 1, '只有卡片上确认了才走到更新');
});

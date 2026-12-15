// 模型分享的薄适配层（view/model-adapter.mjs）与它在 resource-model 里的投影：可分享来源（含 model-router 缺席的降级）、
// 持有机 A 上的签发与撤销（coda/resource-grant@1，调用 id 即 requestId）、经网关 B 的发现通知与撤回、lookup-request 查回的三种结果。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spaceFriends } from '../../../plugins/friends/lib/view-members.mjs';
import * as models from '../../../plugins/friends/view/model-adapter.mjs';
import { projectResources } from '../../../plugins/friends/view/resource-model.mjs';
import { createWrites } from '../../../plugins/friends/view/share-form.mjs';

const KEY = c => `ed25519:${c.repeat(64)}`;
const ME = KEY('e'), PAL = KEY('1'), PAL_A = KEY('3'), PAL_B = KEY('4');
const RG = 'coda/resource-grant@1', SOURCE = 'model-router/source@1', SRC = '3b8e1c52-1f0a-4f6e-9d7c-2a5b8c9d0e1f';
const channel = (node, author, machine, more = {}) => ({ node, scope: 'tailnet/x', author, machine, bound: true, certified: true, updatedAt: 1, ...more });
const member = (id, friends, more = {}) => ({ id, name: id.toUpperCase(), offline: false, entry: { spec: { author: ME } }, author: ME, friends, loaded: true, ...more });
const source = (id, owner, spec = {}) => ({ id, owner, spec: { id: `s-${id}`, name: `来源 ${id}`, protocol: 'anthropic-messages', enabled: true, ...spec }, status: { ready: true } });
const modelGrant = (grantId, over = {}) => ({ grantId, resource: { kind: SOURCE, id: SRC, holder: 'mac-a' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use',
  state: 'active', createdAt: 1, updatedAt: 1, ...over });

function pageCoda({ calls = {}, queries = {}, directory } = {}) {
  const log = { calls: [], queries: [] };
  const answer = async (table, ref, op, input) => {
    const reply = table[`${ref.id} ${op}`] ?? table[op];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : reply;
  };
  return { log,
    call: async (ref, op, input, options) => { log.calls.push([ref, op, input, options]); return answer(calls, ref, op, input); },
    query: async (ref, op, input) => { log.queries.push([ref, op, input]); return (await answer(queries, ref, op, input)) ?? (op === 'list' ? { grants: [] } : undefined); },
    list: async kind => { assert.equal(kind, SOURCE); if (directory instanceof Error) throw directory; return directory ?? []; } };
}
function fixture({ replies = {}, offline = {} } = {}) {
  // A 持有来源（没装好友插件也行），B 是己方网关；PAL 在 B 上经个人证书认证，OLD 只是裸机器绑定。
  const members = [member('mac-a', [channel('a1', PAL, PAL_A)], { offline: offline.a === true }), member('mac-b', [channel('b1', PAL, PAL_B), channel('b2', KEY('2'), KEY('5'), { certified: false })])];
  const asked = [];
  const ask = async (m, type, input) => {
    asked.push([m.id, type, input]);
    const reply = replies[`${m.id} ${type}`] ?? replies[type];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : reply;
  };
  const friends = spaceFriends(members);
  return { members, friends, pal: friends.find(f => f.rootAuthor === PAL), bare: friends.find(f => f.identityKind !== 'person'), ask, asked };
}

test('可分享的来源：只列启用的 Anthropic Messages、持有机在成员里的；没装 model-router（not_found）与没有可分享来源都给可读提示，不当读取故障', async () => {
  const { members } = fixture();
  const directory = [source(SRC, 'mac-a'), source('off', 'mac-a', { enabled: false }), source('chat', 'mac-b', { protocol: 'openai-completions' }), source('far', 'mac-z')];
  assert.deepEqual(await models.targets(members, pageCoda({ directory })), { targets: [{ id: SRC, name: `来源 ${SRC}`, memberId: 'mac-a' }], hint: null });
  assert.deepEqual(await models.targets(members, pageCoda({ directory: Object.assign(new Error('没有协议'), { code: 'not_found' }) })), { targets: [], hint: models.NO_ROUTER });
  assert.deepEqual(await models.targets(members, pageCoda({ directory: [source('off', 'mac-a', { enabled: false })] })), { targets: [], hint: models.NO_SOURCE });
  assert.match((await models.targets(members, pageCoda({ directory: new Error('桥断了') }))).hint, /读不到模型来源：桥断了/);
});

test('签发：在持有机 A 的 coda/resource-grant@1 上 issue（model-use，调用 id 即 requestId），再经在线网关 B 发通知；裸机器绑定的好友当场拒绝、什么也不写', async () => {
  const f = fixture({ replies: { 'models.announce': input => ({ grantId: input.grantId, state: 'announced' }) } });
  const coda = pageCoda({ calls: { issue: input => modelGrant('g1', { resource: input.resource }) }, queries: { get: ({ grantId }) => modelGrant(grantId) } });
  const a = f.members[0];
  const issued = await models.grant({ member: a, members: f.members, friend: f.pal, target: { id: SRC, name: 'Claude 主力' }, requestId: 'r-1' }, f.ask, coda);
  assert.deepEqual(coda.log.calls, [[{ kind: RG, id: 'mac-a' }, 'issue', { resource: { kind: SOURCE, id: SRC, holder: 'mac-a' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use' }, { id: 'r-1' }]]);
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => [ref.id, op, input]), [['mac-a', 'get', { grantId: 'g1' }]], '发通知前先向持有机核对');
  assert.equal(issued.grantId, 'g1');
  assert.ok(['mac-a', 'mac-b'].includes(issued.announcedBy));
  assert.deepEqual(f.asked.map(([, type, input]) => [type, input]), [['models.announce', { grantId: 'g1', api: 'anthropic-messages', target: { kind: SOURCE, id: SRC, holder: 'mac-a' }, displayName: 'Claude 主力', friend: PAL }]]);
  await assert.rejects(models.grant({ member: a, members: f.members, friend: f.bare, target: { id: SRC }, requestId: 'r-2' }, f.ask, coda),
    error => error.refused === true && error.message === models.PERSON_REQUIRED);
  assert.equal(coda.log.calls.length, 1);
  // 网关都明确拒发：授权照样生效，announcedBy 为 null（确实没发）；没收到回执的为 undefined（未知）。
  const refused = fixture({ replies: { 'models.announce': Object.assign(new Error('没有证书'), { refused: true }) } });
  assert.equal((await models.grant({ member: a, members: refused.members, friend: refused.pal, target: { id: SRC }, requestId: 'r-3' }, refused.ask, coda)).announcedBy, null);
  const lost = fixture({ replies: { 'models.announce': new Error('超时') } });
  assert.equal((await models.grant({ member: a, members: lost.members, friend: lost.pal, target: { id: SRC }, requestId: 'r-4' }, lost.ask, coda)).announcedBy, undefined);
});

test('撤销：只发给持有机 A（revoke，调用 id 即 requestId），A 明确拒绝是 refused；撤回通知请各台在线、装了好友插件的网关尽力撤回', async () => {
  const f = fixture({ offline: { a: true }, replies: { 'models.unannounce': input => ({ grantId: input.grantId, state: 'retracted' }) } });
  const coda = pageCoda({ calls: { revoke: modelGrant('g1', { state: 'revoked' }) } });
  assert.equal((await models.revoke({ member: f.members[0], grant: modelGrant('g1'), requestId: 'r-9' }, coda)).state, 'revoked');
  assert.deepEqual(coda.log.calls, [[{ kind: RG, id: 'mac-a' }, 'revoke', { grantId: 'g1' }, { id: 'r-9' }]]);
  models.retract({ members: [...f.members, member('mac-c', [], { loaded: false })], grant: modelGrant('g1') }, f.ask);
  assert.deepEqual(f.asked, [['mac-b', 'models.unannounce', { grantId: 'g1' }]], '离线的 A 与没装好友插件的 C 不问');
  const refusing = pageCoda({ calls: { revoke: Object.assign(new Error('不是你的'), { code: 'forbidden', effects: 'none' }) } });
  await assert.rejects(models.revoke({ member: f.members[0], grant: modelGrant('g1'), requestId: 'r-10' }, refusing), error => error.refused === true && error.remote === true);
});

test('lookup-request 的三种结果经写管线展示：命中 → 完成，明确查无 → 结果无法确认，持有机不可达 → 仍待确认（留着原 requestId）', async () => {
  const f = fixture();
  const a = f.members[0], lookups = [];
  const coda = pageCoda({
    calls: { issue: () => { throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); } },
    queries: { 'lookup-request': input => { lookups.push(input.requestId); const next = outcomes.shift(); if (next instanceof Error) throw next; return next; } },
  });
  const outcomes = [Object.assign(new Error('A 离线'), { code: 'peer_offline' }), { status: 'found', operation: 'issue', outcome: { result: modelGrant('g1') } }, { status: 'not-found' }];
  const writes = createWrites({ ask: f.ask, members: f.members, onChange: () => {} });
  const submit = () => writes.submit({ operation: 'models.grant', member: a, input: { target: { kind: SOURCE, id: SRC } }, type: 'model', friendKey: f.pal.key, autoRetry: true,
    send: body => models.grant({ member: a, members: f.members, friend: f.pal, target: { id: SRC, name: 'Claude' }, requestId: body.requestId }, f.ask, coda),
    look: pending => models.lookup({ member: a, requestId: pending.requestId }, f.ask, coda) });
  const first = await submit();
  assert.equal(first.pending.state, 'pending');
  await writes.lookup(first.pending.requestId);
  assert.deepEqual([first.pending.state, first.error.message], ['pending', 'A 离线'], '不可达：仍待确认');
  await writes.lookup(first.pending.requestId);
  assert.deepEqual([first.pending.state, first.pending.outcome.grantId], ['done', 'g1'], '命中：完成');
  const second = await submit();
  await writes.lookup(second.pending.requestId);
  assert.equal(second.pending.state, 'unconfirmed', '明确查无：结果无法确认');
  assert.deepEqual(lookups, [first.pending.requestId, first.pending.requestId, second.pending.requestId]);
  assert.ok(coda.log.queries.every(([ref, op]) => ref.kind === RG && ref.id === 'mac-a' && op === 'lookup-request'));
});

test('列表与投影：A 的模型授权（按资源种类读）与各台 models.list 的通知投成「模型」行：已通知为可用、没通知为发现同步待补、已撤、持有机离线；收到的通知成 TA 授给我的一行', async () => {
  const notice = { v: 2, issuerRoot: ME, grantId: 'g1', api: 'anthropic-messages', target: { kind: SOURCE, id: SRC, holder: 'mac-a' }, capability: 'model-use', displayName: 'Claude 主力', bridge: 'br', to: PAL };
  const received = { ...notice, grantId: 'g7', target: { kind: SOURCE, id: SRC, holder: 'their-a' }, issuerRoot: PAL, from: PAL, gateway: PAL_B, channel: { node: 'b1', peerNode: null } };
  const f = fixture({ replies: { 'mac-a models.list': { announced: [], received: [], truncated: false }, 'mac-b models.list': { announced: [notice], received: [received], truncated: false } } });
  const coda = pageCoda({ directory: [source(SRC, 'mac-a', { name: 'Claude 主力' })],
    queries: { 'mac-a list': { grants: [modelGrant('g1'), modelGrant('g2'), modelGrant('g3', { state: 'revoked' }), { ...modelGrant('gs'), capability: 'session-read' }] } } });
  const reads = await models.list(f.members, f.ask, coda);
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => [ref.id, op, input]), [['mac-a', 'list', { resource: { kind: SOURCE }, limit: 100 }], ['mac-b', 'list', { resource: { kind: SOURCE }, limit: 100 }]]);
  const { friends } = projectResources({ members: f.members, friends: f.friends, reads });
  const mine = friends.find(g => g.key === f.pal.key);
  assert.deepEqual(mine.out.model.map(r => [r.grantId, r.status, r.resource.name, r.actions]),
    [['g1', 'active', 'Claude 主力', ['revoke']], ['g2', 'catalog_pending', 'Claude 主力', ['revoke', 'announce']], ['g3', 'revoked', 'Claude 主力', []]]);
  assert.equal(mine.out.model[1].raw.discovery, 'missing');
  assert.deepEqual(mine.in.model.map(r => [r.grantId, r.status, r.resource.holder, r.resource.name]), [['g7', 'active', 'their-a', 'Claude 主力']]);
  // A 离线：授权簿读不到，models.list 也不问它。
  const down = fixture({ offline: { a: true }, replies: { 'models.list': { announced: [], received: [], truncated: false } } });
  const offlineReads = await models.list(down.members, down.ask, pageCoda());
  assert.equal(offlineReads['mac-a'].modelGrants.error.code, 'holder_offline');
  assert.deepEqual(down.asked.map(([id, type]) => [id, type]), [['mac-b', 'models.list']]);
});

// ---- 签发收尾：三条路径（直接成功、原 requestId 重试、查回命中）都先向持有机 get，仍有效才发通知 ----
const unknownWrite = () => { throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); };
function issuing(t, { issue, get, lookup }) {
  const f = fixture({ replies: { 'models.announce': input => ({ grantId: input.grantId, state: 'announced' }) } });
  const a = f.members[0], issues = [];
  const coda = pageCoda({ calls: { issue: input => { issues.push(input); return issue(); } }, queries: { get, 'lookup-request': lookup } });
  // 写管线的恢复间隔交给测试手动拨。
  const real = globalThis.setTimeout, timers = [];
  globalThis.setTimeout = (fn, ms, ...rest) => (ms >= 1000 ? (timers.push(fn), { unref() {} }) : real(fn, ms, ...rest));
  t.after(() => { globalThis.setTimeout = real; });
  const writes = createWrites({ ask: f.ask, members: f.members, onChange: () => {} });
  const submit = () => writes.submit({ operation: 'models.grant', member: a, input: { target: { kind: SOURCE, id: SRC } }, type: 'model', friendKey: f.pal.key, autoRetry: true,
    send: body => models.grant({ member: a, members: f.members, friend: f.pal, target: { id: SRC, name: 'Claude' }, requestId: body.requestId }, f.ask, coda),
    look: pending => models.lookup({ member: a, requestId: pending.requestId, issued: { members: f.members, friend: f.pal, name: 'Claude' } }, f.ask, coda) });
  return { f, coda, writes, submit, issues, tick: () => timers.shift()(), announced: () => f.asked.filter(([, type]) => type === 'models.announce').map(([, , input]) => input.grantId) };
}

test('签发收尾 · 直接成功：持有机此刻仍有效才发通知；已撤销、已过期不发并带说明；核对不了也不发', async t => {
  for (const [state, notice, sent] of [['active', undefined, ['g1']], ['revoked', '授权已签发，但它在持有机上此刻已撤销：没有发发现通知', []], ['expired', '授权已签发，但它在持有机上此刻已过期：没有发发现通知', []]]) {
    const one = issuing(t, { issue: () => modelGrant('g1'), get: () => modelGrant('g1', { state }) });
    const entry = await one.submit();
    assert.deepEqual([entry.pending.state, entry.pending.outcome.state, entry.pending.outcome.notice], ['done', state, notice], state);
    assert.deepEqual(one.announced(), sent, state);
  }
  const lost = issuing(t, { issue: () => modelGrant('g1'), get: () => { throw new Error('A 离线'); } });
  const entry = await lost.submit();
  assert.deepEqual([entry.pending.state, entry.pending.outcome.announcedBy], ['done', undefined]);
  assert.match(entry.pending.outcome.notice, /核对不了它此刻的状态（A 离线）/);
  assert.deepEqual(lost.announced(), []);
});

test('签发收尾 · 原 requestId 重试：重试拿回的是首次签发、此后已被撤的那份，按持有机此刻的状态不发通知并带说明', async t => {
  const answers = [unknownWrite, () => modelGrant('g1')];
  const one = issuing(t, { issue: () => answers.shift()(), get: () => modelGrant('g1', { state: 'revoked', revokedAt: 5 }) });
  const entry = await one.submit();
  assert.equal(entry.pending.state, 'pending');
  await one.tick();
  assert.deepEqual(one.issues.length, 2);
  assert.deepEqual([entry.pending.state, entry.pending.outcome.state], ['done', 'revoked']);
  assert.match(entry.pending.outcome.notice, /已撤销/);
  assert.deepEqual(one.announced(), []);
});

test('签发收尾 · 查回命中：命中的授权仍有效才发通知；已过期的不发并带说明；查回本身不再写', async t => {
  for (const [state, sent] of [['active', ['g1']], ['expired', []]]) {
    const one = issuing(t, { issue: unknownWrite, get: () => modelGrant('g1', { state }), lookup: () => ({ status: 'found', operation: 'issue', outcome: { result: modelGrant('g1') } }) });
    const entry = await one.submit();
    await one.writes.lookup(entry.pending.requestId);
    assert.deepEqual([entry.pending.state, entry.pending.outcome.state], ['done', state], state);
    assert.deepEqual(one.announced(), sent, state);
    assert.equal(Boolean(entry.pending.outcome.notice), state !== 'active');
    assert.equal(one.issues.length, 1);
  }
});

test('发通知：网关缺新版 model-router（model_router_missing）就按候选顺序试下一台；都缺时给回「没有可用的网关」', async () => {
  const grant = modelGrant('g1');
  const missing = Object.assign(new Error('没装新版 model-router'), { code: 'model_router_missing', refused: true });
  const all = fixture({ replies: { 'models.announce': missing } });
  assert.deepEqual(await models.announce({ members: all.members, friend: all.pal, grant, name: 'Claude' }, all.ask), { announcedBy: null, notice: models.NO_GATEWAY });
  assert.deepEqual(all.asked.map(([id]) => id), ['mac-a', 'mac-b'], '按候选顺序都试过');
  const next = fixture({ replies: { 'mac-a models.announce': missing, 'mac-b models.announce': { state: 'announced' } } });
  assert.deepEqual(await models.announce({ members: next.members, friend: next.pal, grant, name: 'Claude' }, next.ask), { announcedBy: 'mac-b' });
  // 别的明确拒发混在里面：不说成缺 model-router。
  const mixed = fixture({ replies: { 'mac-a models.announce': missing, 'mac-b models.announce': Object.assign(new Error('没有证书'), { code: 'invalid_state', refused: true }) } });
  assert.deepEqual(await models.announce({ members: mixed.members, friend: mixed.pal, grant, name: 'Claude' }, mixed.ask), { announcedBy: null });
});

test('投影：持有机读不到时页面留着的上次已知授权（stale）没撤的按持有机离线、待核实；收到的通知有电脑读失败或截断时 modelsUnread，没读到（还在读）不算', () => {
  const f = fixture();
  const notices = value => Object.fromEntries(f.members.map(m => [m.id, { models: value(m.id) }]));
  const project = reads => projectResources({ members: f.members, friends: f.friends, reads });
  const stale = project({ 'mac-a': { modelGrants: { grants: [modelGrant('g1'), modelGrant('g2', { state: 'revoked' })], titles: {}, stale: true } } });
  assert.deepEqual(stale.friends.find(g => g.key === f.pal.key).out.model.map(r => [r.grantId, r.status, r.raw.stale]), [['g1', 'holder_offline', true], ['g2', 'revoked', true]]);
  const ok = { announced: [], received: [], truncated: false };
  assert.equal(project(notices(() => ok)).modelsUnread, false);
  assert.equal(project(notices(id => (id === 'mac-a' ? { error: new Error('模块没有回应') } : ok))).modelsUnread, true);
  assert.equal(project(notices(id => (id === 'mac-b' ? { ...ok, truncated: true } : ok))).modelsUnread, true);
  assert.equal(project({}).modelsUnread, false);
});

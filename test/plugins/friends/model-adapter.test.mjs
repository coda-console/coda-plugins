// 模型分享的薄适配层（view/model-adapter.mjs）与它在 resource-model 里的投影：好友模型分享只走宿主原生一条路，页面只管持有机 A 上的签发、改范围与撤销
// （coda/resource-grant@1，调用 id 即 requestId），不发、不撤任何发现通知；可分享的模型只有四种接口的原生服务（持有机离线、宿主低于 Level 80 不可签发）；
// lookup-request 查回的三种结果。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAddress } from '@coda-console/protocol/address';
import { spaceFriends } from '../../../plugins/friends/lib/view-members.mjs';
import * as models from '../../../plugins/friends/view/model-adapter.mjs';
import { projectResources } from '../../../plugins/friends/view/resource-model.mjs';
import { createWrites } from '../../../plugins/friends/view/share-form.mjs';

const KEY = c => `ed25519:${c.repeat(64)}`;
const ME = KEY('e'), PAL = KEY('1'), PAL_A = KEY('3'), PAL_B = KEY('4');
const RG = 'coda/resource-grant@1';
const CHAT = 'openai-completions', RESPONSES = 'openai-responses', ANTHROPIC = 'anthropic-messages', SPEECH = 'openai-speech';
const SVC = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f', SVC2 = '6d7e8f9a-0b1c-4d2e-8f3a-4b5c6d7e8f9a', SVC3 = '7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b';
const OLD_HOST = '这台机器的 Coda 版本太旧，不能签发';
// 旧宿主（API Level 78）的授权簿：list 的资源种类只认协议名，原生接口名一律 invalid_input（effects none）。
const oldSchema = input => {
  if (input.resource && !input.resource.kind.includes('/')) throw Object.assign(new Error('resource.kind 不合协议名的写法'), { code: 'invalid_input', effects: 'none' });
};
// 模块 models.targets 答的一条原生模型服务。
const service = (kind, id, holder, title, more = {}) => ({ kind, id, holder, name: `models/s-${id.slice(0, 4)}`, title, ref: 'magpie/x', location: holder, local: false, offline: false, ...more });
const channel = (node, author, machine, more = {}) => ({ node, scope: 'tailnet/x', author, machine, bound: true, certified: true, updatedAt: 1, ...more });
const member = (id, friends, more = {}) => ({ id, name: id.toUpperCase(), offline: false, entry: { spec: { author: ME } }, author: ME, friends, loaded: true, ...more });
const modelGrant = (grantId, over = {}) => ({ grantId, resource: { kind: CHAT, id: SVC, holder: 'mac-a' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use',
  conditions: {}, state: 'active', createdAt: 1, updatedAt: 1, ...over });
const HOST_NOTICE = '好友的 Coda 升级后，会在模型服务列表里直接看到这项服务，勾上就能用';

// `machines`、`plugins`、`policies` 是 coda/machine@1、coda/plugin@1、model-router/policy@1 的条目；别的种类（如 model-router/source@1）一律不许读。
function pageCoda({ calls = {}, queries = {}, machine, machines = [], plugins = [], policies = [] } = {}) {
  const log = { calls: [], queries: [] };
  const answer = async (table, ref, op, input) => {
    const reply = table[`${ref.id} ${op}`] ?? table[op];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : reply;
  };
  return { log, machine: machine && { id: machine },
    call: async (ref, op, input, options) => { log.calls.push([ref, op, input, options]); return answer(calls, ref, op, input); },
    query: async (ref, op, input) => { log.queries.push([ref, op, input]); return (await answer(queries, ref, op, input)) ?? (op === 'list' ? { grants: [] } : undefined); },
    list: async kind => {
      const value = { 'coda/machine@1': machines, 'coda/plugin@1': plugins, 'model-router/policy@1': policies }[kind];
      assert.ok(value, kind);
      return value;
    } };
}
function fixture({ replies: given = {}, offline = {}, extra = [] } = {}) {
  const replies = { 'models.targets': [], ...given };
  // A 是持有机（没装好友插件也行），B 是己方另一台；PAL 在 B 上经个人证书认证，另一位只是裸机器绑定。
  const members = [member('mac-a', [channel('a1', PAL, PAL_A)], { offline: offline.a === true }), member('mac-b', [channel('b1', PAL, PAL_B), channel('b2', KEY('2'), KEY('5'), { certified: false })]), ...extra];
  const asked = [];
  const ask = async (m, type, input) => {
    asked.push([m.id, type, input]);
    const reply = replies[`${m.id} ${type}`] ?? replies[type];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : reply;
  };
  const friends = spaceFriends(members);
  return { members, friends, pal: friends.find(f => f.rootAuthor === PAL), bare: friends.find(f => f.identityKind !== 'person'), ask, asked, join: holder => members.push(holder) };
}

test('适配层只剩原生授权：不导出发现通知的发、撤，也不导出来源记录与旧宿主分支', () => {
  for (const name of ['announce', 'retract', 'hostAnnounces', 'scopeBlocked', 'MODEL_SOURCE', 'SOURCE_ALL', 'NO_GATEWAY']) assert.equal(models[name], undefined, name);
  assert.equal(models.OLD_HOST, OLD_HOST);
  const invalid = message => Object.assign(new Error(message), { code: 'invalid_input', effects: 'none' });
  assert.equal(models.conditionsUnsupported(invalid('openai-completions 的能力 model-use 没有声明条件，不能附 conditions')), true, '低于 Level 80 的明确答复');
  assert.equal(models.conditionsUnsupported(invalid('conditions 不合 openai-completions 的能力 model-use 声明的条件：/models/0 must NOT have more than 200 characters')), false, '别的输入错误照常透传');
});

test('可分享的模型：模块列的原生服务只留四种接口（不带地址与 Key），按持有机、协议、名称排；按条目的资源种类探持有机，旧宿主写明版本太旧不能签发', async () => {
  // C 没装好友插件、宿主旧（授权簿不认原生种类）；D 离线（不探）。
  const { members, ask, asked, join } = fixture({ extra: [member('mac-c', [], { loaded: false }), member('mac-d', [], { loaded: false, offline: true })], replies: { 'models.targets': [
    service(CHAT, SVC, 'mac-a', 'Magpie', { url: 'http://127.0.0.1:9/v1', key: 'sk-x' }), service(ANTHROPIC, SVC2, 'mac-a', 'Alpha'), service(RESPONSES, SVC3, 'mac-b', 'Resp'),
    service('gemini-generate', 'g-1', 'mac-a', 'Gemini'), service(CHAT, 'c-1', 'mac-c', '旧机'), service(CHAT, 'd-1', 'mac-d', '离线机'),
  ] } });
  const coda = pageCoda({ queries: { 'mac-c list': input => { oldSchema(input); return { grants: [] }; } } });
  const read = await models.targets(members, ask, coda, join);
  assert.deepEqual(read.targets.map(t => [t.memberId, t.kind, t.id, t.api, t.name, t.unsupported ?? null]), [
    ['mac-a', CHAT, SVC, CHAT, 'Magpie', null], ['mac-a', ANTHROPIC, SVC2, ANTHROPIC, 'Alpha', null],
    ['mac-b', RESPONSES, SVC3, RESPONSES, 'Resp', null],
    ['mac-c', CHAT, 'c-1', CHAT, '旧机', OLD_HOST],
    ['mac-d', CHAT, 'd-1', CHAT, '离线机', null],
  ]);
  assert.ok(!/127\.0\.0\.1|sk-x|url|key/.test(JSON.stringify(read.targets)), '不带地址与 Key');
  assert.deepEqual([read.hint, read.problems], [null, []]);
  assert.deepEqual(asked.map(([id, type]) => [id, type]), [['mac-a', 'models.targets']]);
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => JSON.stringify([ref.kind, ref.id, op, input])).sort(), [
    [RG, 'mac-a', 'list', { resource: { kind: ANTHROPIC }, limit: 1 }], [RG, 'mac-a', 'list', { resource: { kind: CHAT }, limit: 1 }],
    [RG, 'mac-b', 'list', { resource: { kind: RESPONSES }, limit: 1 }],
    [RG, 'mac-c', 'list', { resource: { kind: CHAT }, limit: 1 }],
  ].map(one => JSON.stringify(one)).sort(), '按条目的资源种类探，不用无种类的 list；离线的不探');
  assert.deepEqual([CHAT, RESPONSES, ANTHROPIC, SPEECH].map(api => models.apiText(api)), ['OpenAI Chat', 'OpenAI Responses', 'Anthropic Messages', 'OpenAI Speech'], '界面上的协议名');
  // 别的原因探不成：写明读不到授权簿。
  const flaky = fixture({ replies: { 'models.targets': [service(CHAT, SVC, 'mac-a', 'Magpie')] } });
  const probe = await models.targets(flaky.members, flaky.ask, pageCoda({ queries: { list: new Error('断了') } }), flaky.join);
  assert.equal(probe.targets[0].unsupported, '持有机暂不能签发（读不到授权簿：断了）');
  // 一条也没有给提示；读不到写进 problems。
  const local = fixture();
  assert.deepEqual(await models.targets(local.members, local.ask, pageCoda(), local.join), { targets: [], hint: models.NO_MODEL, problems: [] });
  const broken = fixture({ replies: { 'models.targets': new Error('模块没有回应') } });
  const failed = await models.targets(broken.members, broken.ask, pageCoda(), broken.join);
  assert.deepEqual(failed.problems.map(one => one.message), ['读不到空间里的模型服务：模块没有回应']);
  assert.equal(failed.hint, models.NO_MODEL);
});

test('能不能签按此刻的机器状态判：载入时在线、后来离线的不可签发，载入时离线（服务带离线标记）、后来回来的可签；探过签不了的一直写原因', () => {
  const holder = { id: 'mac-a', offline: false }, target = { kind: CHAT, id: SVC, memberId: 'mac-a' };
  assert.equal(models.unavailable(target, holder), null);
  holder.offline = true;
  assert.equal(models.unavailable(target, holder), models.HOLDER_OFFLINE);
  holder.offline = false;
  assert.equal(models.unavailable({ ...target, unsupported: '旧' }, holder), '旧');
});

test('持有机不在这一页的成员里（只在网关 B 上打开）：经空间机器目录找到 X 补进成员，带上服务的离线标记，列出、探授权簿、读详情都对 X；目录里没有的机器不列', async () => {
  const X = '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1', Y = '1a2b3c4d-0000-4000-8000-000000000001';
  const members = [member('mac-b', [channel('b1', PAL, PAL_B)])], asked = [];
  let away = true; // 空间此刻说 X 离线（listPhysical 的 offline）
  const ask = async (m, type) => { asked.push([m.id, type]); return [service(CHAT, SVC, X, 'Magpie', { offline: away }), service(RESPONSES, SVC3, X, 'Resp', { offline: away }), service(CHAT, SVC2, Y, '无名')]; };
  const join = holder => members.push(holder);
  const machines = [{ id: X, spec: { name: 'Mac Studio' }, status: { offline: false } }];
  const coda = pageCoda({ machines, queries: { [`${X} list`]: input => ({ grants: input.limit === 1 ? [] : input.resource.kind === CHAT ? [modelGrant('gx', { resource: { kind: CHAT, id: SVC, holder: X } })] : [] }) } });
  const read = await models.targets(members, ask, coda, join);
  assert.deepEqual(members.slice(1), [{ id: X, name: 'Mac Studio', loaded: false, offline: true }], '离线标记来自服务列表');
  assert.deepEqual(read.targets.map(t => [t.memberId, t.name]), [[X, 'Magpie'], [X, 'Resp']]);
  assert.equal(models.unavailable(read.targets[0], members[1]), models.HOLDER_OFFLINE);
  members[1].offline = false; // 页面按机器目录重读离线后
  assert.equal(models.unavailable(read.targets[0], members[1]), null);
  // 详情读取：X 已在成员里，直接读它的授权簿；只问 models.targets，不问任何通知列表。
  const reads = await models.list(members, ask, coda, join);
  assert.deepEqual(reads[X].modelGrants.grants.map(g => g.grantId), ['gx']);
  assert.equal(reads[X].modelGrants.titles[SVC], 'Magpie');
  assert.equal(members.length, 2, '不重复补');
  assert.ok(asked.every(([, type]) => type === 'models.targets'));
  // 一开始就只读详情（没开过表单）也一样补进 X。
  const fresh = [member('mac-b', [channel('b1', PAL, PAL_B)])];
  away = false;
  const direct = await models.list(fresh, ask, coda, holder => fresh.push(holder));
  assert.deepEqual([fresh.map(m => m.id), direct[X].modelGrants.grants.map(g => g.grantId)], [['mac-b', X], ['gx']]);
});

test('混装：只列前三种接口的旧版不抢在四种都列的前面，哪怕旧版是本机；新版问不成才退回旧版', async () => {
  const plugins = [{ id: 'friends', owner: 'mac-a', spec: { version: '0.46.1' } }, { id: 'friends', owner: 'mac-b', spec: { version: '0.47.0' } }];
  const chat = service(CHAT, SVC, 'mac-a', 'Magpie'), speech = service(SPEECH, SVC2, 'mac-b', 'Breeze TTS');
  const f = fixture({ replies: { 'mac-a models.targets': [chat], 'mac-b models.targets': [chat, speech] } });
  const read = await models.targets(f.members, f.ask, pageCoda({ plugins, machine: 'mac-a' }), f.join);
  assert.deepEqual([f.asked.map(([id]) => id), read.targets.map(t => t.kind)], [['mac-b'], [CHAT, SPEECH]]);
  const down = fixture({ replies: { 'mac-a models.targets': [chat], 'mac-b models.targets': new Error('没有回应') } });
  const left = await models.targets(down.members, down.ask, pageCoda({ plugins, machine: 'mac-a' }), down.join);
  assert.deepEqual([down.asked.map(([id]) => id), left.targets.map(t => t.kind)], [['mac-b', 'mac-a'], [CHAT]]);
});

test('签发语音服务后写明用 coda resources 查地址，不说去勾选', async () => {
  const f = fixture(), held = modelGrant('gv', { resource: { kind: SPEECH, id: SVC, holder: 'mac-a' } });
  const coda = pageCoda({ calls: { issue: held }, queries: { get: held } });
  const issued = await models.grant({ member: f.members[0], friend: f.pal, target: { kind: SPEECH, id: SVC }, conditions: {}, requestId: 'rv' }, coda);
  assert.match(issued.info, /用本机 Agent 的普通会话.*coda resources list openai-speech/);
  assert.doesNotMatch(issued.info, /勾上/);
});

test('选哪台的模块列服务：声明了 models.targets（coda/plugin@1 里好友插件 0.40.0 起）的在前，明确是旧版的不问；问不成就问下一台，都不成才算读不到', async () => {
  const plugins = [{ id: 'friends', owner: 'mac-a', spec: { version: '0.39.0' } }, { id: 'friends', owner: 'mac-b', spec: { version: '0.40.0' } }];
  const ok = fixture({ replies: { 'models.targets': [service(CHAT, SVC, 'mac-b', 'Magpie')] } });
  const listed = await models.targets(ok.members, ok.ask, pageCoda({ plugins, machine: 'mac-a' }), ok.join);
  assert.deepEqual(ok.asked.map(([id, type]) => [id, type]), [['mac-b', 'models.targets']], '首位的 A 是旧版 friends（本机也不问）');
  assert.deepEqual([listed.targets.map(t => t.id), listed.problems], [[SVC], []]);
  // 读不到版本：本机先问，它没有回应就问下一台。
  const retry = fixture({ replies: { 'mac-a models.targets': new Error('模块没有回应'), 'mac-b models.targets': [service(CHAT, SVC, 'mac-b', 'Magpie')] } });
  const again = await models.targets(retry.members, retry.ask, pageCoda({ machine: 'mac-a' }), retry.join);
  assert.deepEqual([retry.asked.map(([id]) => id), again.targets.map(t => t.id), again.problems], [['mac-a', 'mac-b'], [SVC], []]);
  // 都是旧版：一台也不问，写明读不到。
  const old = fixture();
  const none = await models.targets(old.members, old.ask, pageCoda({ plugins: plugins.map(one => ({ ...one, spec: { version: '0.38.0' } })) }), old.join);
  assert.deepEqual([old.asked, none.problems.map(one => one.message)], [[], ['读不到空间里的模型服务：没有在线、装了新版好友插件的电脑']]);
});

test('签发、查回、核对与撤销都只发往服务的持有机（这里是 B）：payload 是 { kind: 接口名, id: 服务 UUID, holder } 加 conditions；不问任何一台发、撤通知', async () => {
  const native = (grantId, over = {}) => modelGrant(grantId, { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, ...over });
  const f = fixture();
  const b = f.members[1];
  const coda = pageCoda({ calls: { issue: input => native('g5', { resource: input.resource, conditions: input.conditions }), revoke: native('g5', { state: 'revoked' }) },
    queries: { get: ({ grantId }) => native(grantId), 'lookup-request': { status: 'found', operation: 'issue', outcome: { result: native('g6') } } } });
  const issued = await models.grant({ member: b, friend: f.pal, target: { kind: CHAT, id: SVC }, conditions: {}, requestId: 'r-n1' }, coda);
  assert.deepEqual(coda.log.calls, [[{ kind: RG, id: 'mac-b' }, 'issue', { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use', conditions: {} }, { id: 'r-n1' }]]);
  assert.deepEqual([issued.grantId, issued.info, issued.notice], ['g5', HOST_NOTICE, undefined]);
  const found = await models.lookup({ member: b, requestId: 'r-n2', issued: true }, f.ask, coda);
  assert.deepEqual([found.outcome.grantId, found.outcome.info], ['g6', HOST_NOTICE]);
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => [ref.kind, ref.id, op, input]),
    [[RG, 'mac-b', 'get', { grantId: 'g5' }], [RG, 'mac-b', 'lookup-request', { requestId: 'r-n2' }], [RG, 'mac-b', 'get', { grantId: 'g6' }]], '签发后先向持有机核对现态');
  assert.equal((await models.revoke({ member: b, grant: native('g5'), requestId: 'r-n3' }, coda)).state, 'revoked');
  assert.deepEqual(coda.log.calls.at(-1), [{ kind: RG, id: 'mac-b' }, 'revoke', { grantId: 'g5' }, { id: 'r-n3' }]);
  assert.deepEqual(f.asked, [], '没问任何一台 models.announce、models.unannounce');
  // 裸机器绑定的好友当场拒绝、什么也不写。
  await assert.rejects(models.grant({ member: b, friend: f.bare, target: { kind: CHAT, id: SVC }, conditions: {}, requestId: 'r-2' }, coda),
    error => error.refused === true && error.message === models.PERSON_REQUIRED);
  assert.equal(coda.log.calls.length, 2);
  // 持有机明确拒绝撤销是 refused。
  const refusing = pageCoda({ calls: { revoke: Object.assign(new Error('不是你的'), { code: 'forbidden', effects: 'none' }) } });
  await assert.rejects(models.revoke({ member: b, grant: native('g5'), requestId: 'r-10' }, refusing), error => error.refused === true && error.remote === true);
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
  const submit = () => writes.submit({ operation: 'models.grant', member: a, input: { target: { kind: CHAT, id: SVC } }, type: 'model', friendKey: f.pal.key, autoRetry: true,
    send: body => models.grant({ member: a, friend: f.pal, target: { kind: CHAT, id: SVC }, conditions: {}, requestId: body.requestId }, coda),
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

test('列表与投影：A 的模型授权（各接口按资源种类各读）投成「模型」行：有效即可用、已撤；带 conditions 的可改范围；收到的方向没有模型行', async () => {
  const f = fixture({ replies: { 'models.targets': [service(CHAT, SVC, 'mac-a', 'Magpie')] } });
  const coda = pageCoda({ queries: { 'mac-a list': ({ resource }) => ({ grants: resource.kind === CHAT
    ? [modelGrant('g1'), modelGrant('g3', { state: 'revoked' }), { ...modelGrant('gs'), capability: 'session-read' }, modelGrant('g79', { conditions: undefined })] : [] }) } });
  const reads = await models.list(f.members, f.ask, coda, f.join);
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => [ref.id, op, input]).sort(),
    ['mac-a', 'mac-b'].flatMap(id => [CHAT, RESPONSES, ANTHROPIC, SPEECH].map(kind => [id, 'list', { resource: { kind }, limit: 100 }])).sort());
  assert.deepEqual(f.asked.map(([id, type]) => [id, type]), [['mac-a', 'models.targets']], '不问 models.list');
  assert.deepEqual(Object.keys(reads['mac-a']), ['modelGrants']);
  const { friends } = projectResources({ members: f.members, friends: f.friends, reads });
  const mine = friends.find(g => g.key === f.pal.key);
  assert.deepEqual(mine.out.model.map(r => [r.grantId, r.status, r.resource.name, r.actions, r.originNote]).sort(), [
    ['g1', 'active', 'Magpie', ['revoke', 'restrict'], '正本在持有机 MAC-A'], ['g3', 'revoked', 'Magpie', [], '正本在持有机 MAC-A'],
    ['g79', 'unavailable', 'Magpie', ['revoke'], '正本在持有机 MAC-A']], '低于 Level 80 读出的旧授权（不带 conditions）不可用、只能撤销');
  assert.equal(mine.out.model.find(r => r.grantId === 'g1').raw.discovery, undefined);
  assert.deepEqual(mine.in.model, []);
  assert.equal('nativeNotices' in mine, false);
  // A 离线：授权簿读不到。
  const down = fixture({ offline: { a: true } });
  const offlineReads = await models.list(down.members, down.ask, pageCoda(), down.join);
  assert.equal(offlineReads['mac-a'].modelGrants.error.code, 'holder_offline');
  assert.deepEqual(down.asked.map(([id, type]) => [id, type]), [['mac-b', 'models.targets']]);
});

test('旧宿主（API Level 78）的授权簿不认原生种类：当作没有，不把整台标成读取失败；别的原因只有几种没读成的，读成的照列、没读成的按读取故障报', async () => {
  const f = fixture();
  const coda = pageCoda({ queries: { 'mac-a list': input => { oldSchema(input); return { grants: [] }; } } });
  const reads = await models.list(f.members, f.ask, coda, f.join);
  assert.deepEqual([reads['mac-a'].modelGrants.error, reads['mac-a'].modelGrants.grants, reads['mac-a'].modelGrants.unread], [undefined, [], undefined]);
  const project = value => projectResources({ members: f.members, friends: f.friends, reads: value });
  assert.deepEqual(project(reads).problems, []);
  // 新宿主上只有一种没读成：读成的照列，那一种按读取故障报（页面另把它上次的行标待核实留着）。
  const flaky = pageCoda({ queries: { 'mac-a list': input => { if (input.resource.kind === RESPONSES) throw Object.assign(new Error('超时'), { code: 'timeout' }); return { grants: input.resource.kind === CHAT ? [modelGrant('g1')] : [] }; } } });
  const partial = await models.list(f.members, f.ask, flaky, f.join);
  assert.deepEqual([partial['mac-a'].modelGrants.grants.map(g => g.grantId), partial['mac-a'].modelGrants.unread.map(one => one.kind)], [['g1'], [RESPONSES]]);
  const shown = project(partial);
  assert.deepEqual(shown.problems.map(one => [one.memberId, one.source, one.code]), [['mac-a', 'modelGrants', 'timeout']]);
  assert.deepEqual(shown.friends.find(g => g.key === f.pal.key).out.model.map(r => r.grantId), ['g1']);
  const kept = project({ 'mac-a': { modelGrants: { grants: [modelGrant('g9', { resource: { kind: RESPONSES, id: SVC3, holder: 'mac-a' }, stale: true })], titles: {} } } });
  assert.deepEqual(kept.friends.find(g => g.key === f.pal.key).out.model.map(r => [r.grantId, r.status]), [['g9', 'holder_offline']], '逐条标待核实的按持有机离线、待核实');
  // 一种也没读成：整台读取失败。
  const down = pageCoda({ queries: { 'mac-a list': () => { throw Object.assign(new Error('断了'), { code: 'peer_offline' }); } } });
  assert.equal((await models.list(f.members, f.ask, down, f.join))['mac-a'].modelGrants.error.code, 'peer_offline');
});

// ---- 签发收尾：三条路径（直接成功、原 requestId 重试、查回命中）都先向持有机 get，仍有效才给成功说明 ----
const unknownWrite = () => { throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); };
function issuing(t, { issue, get, lookup }) {
  const f = fixture();
  const a = f.members[0], issues = [];
  const coda = pageCoda({ calls: { issue: input => { issues.push(input); return issue(); } }, queries: { get, 'lookup-request': lookup } });
  // 写管线的恢复间隔交给测试手动拨。
  const real = globalThis.setTimeout, timers = [];
  globalThis.setTimeout = (fn, ms, ...rest) => (ms >= 1000 ? (timers.push(fn), { unref() {} }) : real(fn, ms, ...rest));
  t.after(() => { globalThis.setTimeout = real; });
  const writes = createWrites({ ask: f.ask, members: f.members, onChange: () => {} });
  const submit = () => writes.submit({ operation: 'models.grant', member: a, input: { target: { kind: CHAT, id: SVC } }, type: 'model', friendKey: f.pal.key, autoRetry: true,
    send: body => models.grant({ member: a, friend: f.pal, target: { kind: CHAT, id: SVC }, conditions: {}, requestId: body.requestId }, coda),
    look: pending => models.lookup({ member: a, requestId: pending.requestId, issued: true }, f.ask, coda) });
  return { f, coda, writes, submit, issues, tick: () => timers.shift()() };
}

test('签发收尾 · 直接成功：持有机此刻仍有效才给 info；已撤销、已过期只带说明；核对不了也只带说明', async t => {
  for (const [state, notice, info] of [['active', undefined, HOST_NOTICE], ['revoked', '授权已签发，但它在持有机上此刻已撤销', undefined], ['expired', '授权已签发，但它在持有机上此刻已过期', undefined]]) {
    const one = issuing(t, { issue: () => modelGrant('g1'), get: () => modelGrant('g1', { state }) });
    const entry = await one.submit();
    assert.deepEqual([entry.pending.state, entry.pending.outcome.state, entry.pending.outcome.notice, entry.pending.outcome.info], ['done', state, notice, info], state);
    assert.deepEqual(one.f.asked, [], state);
  }
  const lost = issuing(t, { issue: () => modelGrant('g1'), get: () => { throw new Error('A 离线'); } });
  const entry = await lost.submit();
  assert.deepEqual([entry.pending.state, entry.pending.outcome.info], ['done', undefined]);
  assert.equal(entry.pending.outcome.notice, '授权已签发，但核对不了它此刻的状态（A 离线）');
});

test('签发收尾 · 原 requestId 重试：重试拿回的是首次签发、此后已被撤的那份，按持有机此刻的状态不给 info 并带说明', async t => {
  const answers = [unknownWrite, () => modelGrant('g1')];
  const one = issuing(t, { issue: () => answers.shift()(), get: () => modelGrant('g1', { state: 'revoked', revokedAt: 5 }) });
  const entry = await one.submit();
  assert.equal(entry.pending.state, 'pending');
  await one.tick();
  assert.deepEqual(one.issues.length, 2);
  assert.deepEqual([entry.pending.state, entry.pending.outcome.state, entry.pending.outcome.info], ['done', 'revoked', undefined]);
  assert.match(entry.pending.outcome.notice, /已撤销/);
});

test('签发收尾 · 查回命中：命中的授权仍有效才给 info；已过期、已撤销的只带说明；查回本身不再写', async t => {
  for (const state of ['active', 'expired', 'revoked']) {
    const one = issuing(t, { issue: unknownWrite, get: () => modelGrant('g1', { state }), lookup: () => ({ status: 'found', operation: 'issue', outcome: { result: modelGrant('g1') } }) });
    const entry = await one.submit();
    await one.writes.lookup(entry.pending.requestId);
    assert.deepEqual([entry.pending.state, entry.pending.outcome.state, entry.pending.outcome.info], ['done', state, state === 'active' ? HOST_NOTICE : undefined], state);
    assert.equal(Boolean(entry.pending.outcome.notice), state !== 'active');
    assert.equal(one.issues.length, 1);
  }
});

test('投影：持有机读不到时页面留着的上次已知授权（stale）没撤的按持有机离线、待核实', () => {
  const f = fixture();
  const stale = projectResources({ members: f.members, friends: f.friends, reads: { 'mac-a': { modelGrants: { grants: [modelGrant('g1'), modelGrant('g2', { state: 'revoked' })], titles: {}, stale: true } } } });
  assert.deepEqual(stale.friends.find(g => g.key === f.pal.key).out.model.map(r => [r.grantId, r.status, r.raw.stale]), [['g1', 'holder_offline', true], ['g2', 'revoked', true]]);
  assert.equal('modelsUnread' in stale, false);
});

// ---- 按型号授权：conditions、update-scope、型号列表、粘贴引用与旧宿主 ----

test('按型号授权 · 签发：一律带 conditions——全部型号是 {}，指定型号是 { models }', async () => {
  const f = fixture();
  const b = f.members[1];
  const coda = pageCoda({ calls: { issue: input => modelGrant('g1', { resource: input.resource, conditions: input.conditions }) }, queries: { get: ({ grantId }) => modelGrant(grantId) } });
  const issue = (conditions, requestId) => models.grant({ member: b, friend: f.pal, target: { kind: CHAT, id: SVC }, conditions, requestId }, coda);
  await issue({}, 'r-all');
  await issue({ models: ['gpt-x', 'strata/qwen4'] }, 'r-some');
  const base = { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use' };
  assert.deepEqual(coda.log.calls.map(([ref, op, input, options]) => [ref.id, op, input, options]), [
    ['mac-b', 'issue', { ...base, conditions: {} }, { id: 'r-all' }],
    ['mac-b', 'issue', { ...base, conditions: { models: ['gpt-x', 'strata/qwen4'] } }, { id: 'r-some' }],
  ]);
});

test('按型号授权 · 改范围：update-scope 只发给持有机（{ grantId, conditions }，调用 id 即 requestId），给回持有机答的授权；持有机明确拒绝是 refused', async () => {
  const f = fixture();
  const answered = modelGrant('g1', { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, conditions: { models: ['b-model', 'a-model'] }, updatedAt: 9 });
  const coda = pageCoda({ calls: { 'mac-b update-scope': answered } });
  const held = modelGrant('g1', { resource: { kind: CHAT, id: SVC, holder: 'mac-b' } });
  assert.equal(await models.updateScope({ member: f.members[1], grant: held, conditions: { models: ['a-model', 'b-model'] }, requestId: 'r-u1' }, coda), answered, '以持有机的答复为准');
  await models.updateScope({ member: f.members[1], grant: held, conditions: {}, requestId: 'r-u2' }, coda);
  assert.deepEqual(coda.log.calls.map(([ref, op, input, options]) => [ref.kind, ref.id, op, input, options]), [
    [RG, 'mac-b', 'update-scope', { grantId: 'g1', conditions: { models: ['a-model', 'b-model'] } }, { id: 'r-u1' }],
    [RG, 'mac-b', 'update-scope', { grantId: 'g1', conditions: {} }, { id: 'r-u2' }],
  ]);
  const refusing = pageCoda({ calls: { 'update-scope': Object.assign(new Error('授权已撤销'), { code: 'conflict', effects: 'none' }) } });
  await assert.rejects(models.updateScope({ member: f.members[1], grant: held, conditions: {}, requestId: 'r-u3' }, refusing), error => error.refused === true && error.remote === true);
  assert.notEqual(models.hostScope('mac-b'), 'legacy', '别的拒绝不当成旧宿主');
  // 查回改范围：lookup-request 命中的就是改后的授权。
  const looking = pageCoda({ queries: { 'lookup-request': { status: 'found', operation: 'update-scope', outcome: { result: answered } } } });
  assert.deepEqual(await models.lookup({ member: f.members[1], requestId: 'r-u1' }, f.ask, looking), { status: 'found', operation: 'update-scope', outcome: answered });
  assert.deepEqual(f.asked, []);
});

test('旧宿主提示 · 只认只读信号：授权簿读出的 model-use 授权带 conditions 是 Level 80、不带是低于 80（这台签不了，写明版本太旧），没有授权的不确定；写被拒（哪怕是 invalid_input）都不记', async () => {
  const f = fixture();
  const on = (holder, over = {}) => modelGrant(`g-${holder}`, { resource: { kind: CHAT, id: SVC, holder }, ...over });
  const listing = { 'h79 list': { grants: [on('h79', { conditions: undefined })] }, 'h80 list': { grants: [on('h80')] } };
  // 载入时按种类的探测（targets）与详情的列表（list）都是只读信号。
  const members = [member('hq', []), ...['h79', 'h80', 'hnone'].map(id => member(id, [], { loaded: false }))];
  const read = await models.targets(members, async () => ['h79', 'h80', 'hnone'].map(id => service(CHAT, SVC, id, id)), pageCoda({ queries: listing }), () => {});
  assert.deepEqual(['h79', 'h80', 'hnone'].map(models.hostScope), ['legacy', 'scoped', null]);
  const at = id => members.find(m => m.id === id);
  assert.deepEqual(read.targets.map(t => [t.memberId, models.unavailable(t, at(t.memberId))]), [['h79', OLD_HOST], ['h80', null], ['hnone', null]], '低于 80 的不能签发；不确定的照常签');
  assert.equal(models.unavailable({ kind: CHAT, id: SVC }, { id: 'H79', offline: false }), OLD_HOST, '机器 ID 不分大小写');
  await models.list([member('hlist', [], { loaded: false })], f.ask, pageCoda({ queries: { 'hlist list': ({ resource }) => ({ grants: resource.kind === CHAT ? [on('hlist', { conditions: { models: ['a'] } })] : [] }) } }), () => {});
  assert.equal(models.hostScope('hlist'), 'scoped');
  // 写被拒：Level 80 的普通 invalid_input、不确定的台带 conditions 被拒，都不记。
  const refusing = pageCoda({ calls: { issue: Object.assign(new Error('conditions 不合声明的条件'), { code: 'invalid_input', effects: 'none' }) } });
  for (const id of ['h80', 'hnone']) {
    await assert.rejects(models.grant({ member: member(id, [], { loaded: false }), friend: f.pal, target: { kind: CHAT, id: SVC }, conditions: { models: ['x'] }, requestId: `r-${id}` }, refusing),
      error => error.refused === true && error.code === 'invalid_input');
  }
  assert.deepEqual([models.hostScope('h80'), models.hostScope('hnone')], ['scoped', null]);
  // 写成了的回执也是信号：回执不带 conditions 就是低于 80，之后这台签不了。
  const bare = pageCoda({ calls: { issue: () => on('hbare', { conditions: undefined }) }, queries: { get: () => on('hbare', { conditions: undefined }) } });
  await models.grant({ member: member('hbare', [], { loaded: false }), friend: f.pal, target: { kind: CHAT, id: SVC }, conditions: {}, requestId: 'r-bare' }, bare);
  assert.equal(models.hostScope('hbare'), 'legacy');
  assert.equal(models.unavailable({ kind: CHAT, id: SVC }, { id: 'hbare', offline: false }), OLD_HOST);
});

test('按型号授权 · 显示：不带 conditions 的旧授权、conditions {} 都是全部型号（null），{ models } 给型号列表', () => {
  assert.equal(models.scopedModels(modelGrant('g1')), null);
  assert.equal(models.scopedModels(modelGrant('g2', { conditions: {} })), null);
  assert.deepEqual(models.scopedModels(modelGrant('g3', { conditions: { models: ['a', 'b'] } })), ['a', 'b']);
});

test('按型号授权 · 型号 ID 的约束：非空、去重，每项 1–200 字符，至多 100 项', () => {
  assert.equal(models.modelsProblem(['a', 'b/c']), null);
  assert.equal(models.modelsProblem([]), '至少选一个型号');
  assert.equal(models.modelsProblem(['a', 'a']), '型号有重复');
  assert.match(models.modelsProblem(['x'.repeat(201)]), /^型号 ID 至多 200 个字符/);
  assert.equal(models.modelsProblem(['x'.repeat(200)]), null);
  assert.equal(models.modelsProblem(Array.from({ length: 101 }, (_, i) => `m${i}`)), '至多 100 个型号，现在 101 个');
  assert.equal(models.modelsProblem(Array.from({ length: 100 }, (_, i) => `m${i}`)), null);
});

test('按型号授权 · 粘贴引用：coda://<接口名>/<UUID>?model=<型号> 认四种接口，UUID 小写、型号经 URL 解码（%2F 是 /）；别的不认', () => {
  assert.deepEqual(models.parseRef(`coda://openai-completions/${SVC.toUpperCase()}?model=strata%2Fqwen4-35b-a3b-ud-iq4-xs`),
    { kind: CHAT, id: SVC, model: 'strata/qwen4-35b-a3b-ud-iq4-xs' });
  assert.deepEqual(models.parseRef(`  coda://anthropic-messages/${SVC}?effort=high&model=claude%20x+y  `), { kind: ANTHROPIC, id: SVC, model: 'claude x+y' }, '+ 不当空格');
  assert.deepEqual(models.parseRef(`coda://openai-responses/${SVC}`), { kind: RESPONSES, id: SVC });
  assert.deepEqual(models.parseRef(`coda://openai-speech/${SVC}?model=breeze-tts-2`), { kind: SPEECH, id: SVC, model: 'breeze-tts-2' });
  assert.equal(models.parseRef(`coda://gemini-generate/${SVC}?model=x`), null);
  assert.equal(models.parseRef(`coda://openai-completions/not-a-uuid?model=x`), null);
  assert.equal(models.parseRef(`coda://openai-completions/${SVC}?model=%E0%A4%A`), null, '坏编码不认');
  assert.equal(models.parseRef('Magpie'), null);
});

test('按型号授权 · 粘贴新址 coda://coda.model/source/<UUID>：不说接口（kind 为 null）；参数只认写法规范的 model，别的一律不认', () => {
  const source = `coda://coda.model/source/${SVC}`;
  assert.deepEqual(models.parseRef(` ${source} `), { kind: null, id: SVC });
  assert.deepEqual(models.parseRef(`${source}?model=strata%2Fqwen4%20%28a%29`), { kind: null, id: SVC, model: 'strata/qwen4 (a)' });
  assert.deepEqual(models.parseRef(`${source}?model=`), { kind: null, id: SVC });
  for (const bad of [`${source}?effort=high`, `${source}?model=x&effort=high`, `${source}?effort=high&model=x`, `${source}?model=a&model=b`, `${source}?`, `${source}#x`, `${source}/`, `${source}?model=%E0%A4%A`, `${source}?model=a/b`,
    `coda://coda.model/source/${SVC.toUpperCase()}`, `coda://coda.model/receiver/${SVC}`, `coda://coda.agent/instance/${SVC}`, `coda://alice.model/source/${SVC}`, 'coda://coda.model/source/x'])
    assert.equal(models.parseRef(bad), null, bad);
});

test('按型号授权 · 粘贴新址：参数的字符与长度限制同协议包的 parseAddress——控制字符、改变显示方向的字符、超长的值与整串都不认', () => {
  const source = `coda://coda.model/source/${SVC}`, refOf = model => `${source}?model=${encodeURIComponent(model)}`;
  const same = (model, ok) => {
    assert.equal(parseAddress(refOf(model)) !== null, ok, `协议包：${JSON.stringify(model.slice(0, 20))}`);
    assert.deepEqual(models.parseRef(refOf(model)), ok ? { kind: null, id: SVC, model } : null, JSON.stringify(model.slice(0, 20)));
  };
  assert.equal(models.parseRef(`${source}?model=x%0Ay`), null);
  for (const [from, to] of [[0, 0x1f], [0x7f, 0x9f], [0x61c, 0x61c], [0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069]]) {
    for (let code = from; code <= to; code++) same(`x${String.fromCharCode(code)}y`, false);
    for (const code of [from - 1, to + 1]) if (code > 0x20 && code !== 0x7e) same(`x${String.fromCharCode(code)}y`, true);
  }
  same('a'.repeat(4096), true);
  same('a'.repeat(4097), false);
  same('型'.repeat(900), true);
  same('型'.repeat(910), false);   // 值才 2730 字节，编码后整串超过 8192 字节
});

test('按型号授权 · 引用对清单：新址的接口以可分享清单里的为准、再套允许列表；对不上、不止一条都不认；旧址仍按接口与 ID', () => {
  const item = (kind, id = SVC) => ({ id, raw: { kind } }), modern = models.parseRef(`coda://coda.model/source/${SVC}`), legacy = models.parseRef(`coda://openai-completions/${SVC}`);
  const other = '00000000-0000-4000-8000-000000000001', chat = item(CHAT), speech = item(SPEECH);
  assert.equal(models.findRef([item(CHAT, other), speech], modern), speech);
  assert.equal(models.findRef([item(CHAT, other)], modern), undefined);
  assert.equal(models.findRef([item('gemini-generate')], modern), undefined, '清单里是不能分享的接口');
  assert.equal(models.findRef([chat, speech], modern), undefined, '同一个 ID 两种接口：不猜');
  assert.equal(models.findRef([speech, chat], legacy), chat);
  assert.equal(models.findRef([speech], legacy), undefined);
});

test('按型号授权 · 型号列表：问空间里 model-router 的策略记录（model-router/policy@1 models，leafId 是服务 ID），持有机那台优先、再本机、再别台，问不成问下一台；都不成或没有就抛错', async () => {
  const policies = [{ id: 'p-z', owner: 'mac-z' }, { id: 'p-a', owner: 'mac-a' }, { id: 'p-b', owner: 'MAC-B' }];
  const coda = pageCoda({ machine: 'mac-a', policies, queries: { 'p-b models': new Error('叶子没有回答'), 'p-a models': { ids: ['gpt-x', 'm2'] } } });
  assert.deepEqual(await models.modelIds(coda, { id: SVC, holder: 'mac-b' }), ['gpt-x', 'm2']);
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => [ref.kind, ref.id, op, input]), [
    ['model-router/policy@1', 'p-b', 'models', { leafId: SVC }], ['model-router/policy@1', 'p-a', 'models', { leafId: SVC }]]);
  await assert.rejects(models.modelIds(pageCoda({ policies: [{ id: 'p-a', owner: 'mac-a' }], queries: { models: new Error('上游没回答') } }), { id: SVC, holder: 'mac-b' }), /上游没回答/);
  await assert.rejects(models.modelIds(pageCoda(), { id: SVC, holder: 'mac-b' }), /没有装模型管理与路由/);
});

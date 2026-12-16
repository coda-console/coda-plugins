// 模型分享的薄适配层（view/model-adapter.mjs）与它在 resource-model 里的投影：可分享的模型（原生模型服务与 Anthropic 来源，持有机离线、旧版不可签发）、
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
const CHAT = 'openai-completions', RESPONSES = 'openai-responses', ANTHROPIC = 'anthropic-messages';
const SVC = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f', SVC2 = '6d7e8f9a-0b1c-4d2e-8f3a-4b5c6d7e8f9a', SVC3 = '7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b';
// 模块 models.targets 答的一条原生模型服务。
// 旧宿主（API Level 78）的授权簿：list 的资源种类只认协议名，原生接口名一律 invalid_input（effects none）。
const oldSchema = input => {
  if (input.resource && !input.resource.kind.includes('/')) throw Object.assign(new Error('resource.kind 不合协议名的写法'), { code: 'invalid_input', effects: 'none' });
};
const service = (kind, id, holder, title, more = {}) => ({ kind, id, holder, name: `models/s-${id.slice(0, 4)}`, title, ref: 'magpie/x', location: holder, local: false, offline: false, ...more });
const channel = (node, author, machine, more = {}) => ({ node, scope: 'tailnet/x', author, machine, bound: true, certified: true, updatedAt: 1, ...more });
const member = (id, friends, more = {}) => ({ id, name: id.toUpperCase(), offline: false, entry: { spec: { author: ME } }, author: ME, friends, loaded: true, ...more });
const source = (id, owner, spec = {}) => ({ id, owner, spec: { id: `s-${id}`, name: `来源 ${id}`, protocol: 'anthropic-messages', enabled: true, ...spec }, status: { ready: true } });
const modelGrant = (grantId, over = {}) => ({ grantId, resource: { kind: SOURCE, id: SRC, holder: 'mac-a' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use',
  state: 'active', createdAt: 1, updatedAt: 1, ...over });

// `directory` 是空间里的 model-router/source@1，`machines`、`plugins`、`policies` 是 coda/machine@1、coda/plugin@1、model-router/policy@1 的条目。
function pageCoda({ calls = {}, queries = {}, directory, machine, machines = [], plugins = [], policies = [] } = {}) {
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
      const value = { [SOURCE]: directory ?? [], 'coda/machine@1': machines, 'coda/plugin@1': plugins, 'model-router/policy@1': policies }[kind];
      assert.ok(value, kind);
      if (value instanceof Error) throw value;
      return value;
    } };
}
function fixture({ replies: given = {}, offline = {}, extra = [] } = {}) {
  const replies = { 'models.targets': [], ...given };
  // A 持有来源（没装好友插件也行），B 是己方网关；PAL 在 B 上经个人证书认证，OLD 只是裸机器绑定。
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

test('可分享的模型：模块列的原生服务只留三种接口（不带地址与 Key）加上启用的 Anthropic 来源，按持有机、协议、名称排；按条目的资源种类探持有机，旧宿主签不了原生服务、来源照常', async () => {
  // C 没装好友插件、宿主旧（授权簿不认原生种类）；D 离线（不探）。
  const { members, ask, asked, join } = fixture({ extra: [member('mac-c', [], { loaded: false }), member('mac-d', [], { loaded: false, offline: true })], replies: { 'models.targets': [
    service(CHAT, SVC, 'mac-a', 'Magpie', { url: 'http://127.0.0.1:9/v1', key: 'sk-x' }), service(ANTHROPIC, SVC2, 'mac-a', 'Alpha'), service(RESPONSES, SVC3, 'mac-b', 'Resp'),
    service('gemini-generate', 'g-1', 'mac-a', 'Gemini'), service(CHAT, 'c-1', 'mac-c', '旧机'), service(CHAT, 'd-1', 'mac-d', '离线机'),
  ] } });
  const directory = [source(SRC, 'mac-a', { name: 'Zeta' }), source('csrc', 'mac-c', { name: '旧机来源' }), source('off', 'mac-a', { enabled: false }),
    source('chat', 'mac-b', { protocol: 'openai-completions' }), source('far', 'mac-z')];
  const coda = pageCoda({ directory, queries: { 'mac-c list': input => { oldSchema(input); return { grants: [] }; } } });
  const read = await models.targets(members, ask, coda, join);
  const OLD = '持有机暂不能签发（宿主版本过旧或读不到授权簿：resource.kind 不合协议名的写法）';
  assert.deepEqual(read.targets.map(t => [t.memberId, t.kind, t.id, t.api, t.name, t.unsupported ?? null]), [
    ['mac-a', CHAT, SVC, CHAT, 'Magpie', null], ['mac-a', ANTHROPIC, SVC2, ANTHROPIC, 'Alpha', null], ['mac-a', SOURCE, SRC, ANTHROPIC, 'Zeta', null],
    ['mac-b', RESPONSES, SVC3, RESPONSES, 'Resp', null],
    ['mac-c', CHAT, 'c-1', CHAT, '旧机', OLD], ['mac-c', SOURCE, 'csrc', ANTHROPIC, '旧机来源', null],
    ['mac-d', CHAT, 'd-1', CHAT, '离线机', null],
  ]);
  assert.ok(!/127\.0\.0\.1|sk-x|url|key/.test(JSON.stringify(read.targets)), '不带地址与 Key');
  assert.deepEqual([read.hint, read.problems], [null, []]);
  assert.deepEqual(asked.map(([id, type]) => [id, type]), [['mac-a', 'models.targets']]);
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => JSON.stringify([ref.kind, ref.id, op, input])).sort(), [
    [RG, 'mac-a', 'list', { resource: { kind: ANTHROPIC }, limit: 1 }], [RG, 'mac-a', 'list', { resource: { kind: CHAT }, limit: 1 }], [RG, 'mac-a', 'list', { resource: { kind: SOURCE }, limit: 1 }],
    [RG, 'mac-b', 'list', { resource: { kind: RESPONSES }, limit: 1 }],
    [RG, 'mac-c', 'list', { resource: { kind: CHAT }, limit: 1 }], [RG, 'mac-c', 'list', { resource: { kind: SOURCE }, limit: 1 }],
  ].map(one => JSON.stringify(one)).sort(), '按条目的资源种类探，不用无种类的 list；离线的不探');
  assert.deepEqual([CHAT, RESPONSES, ANTHROPIC].map(api => models.apiText(api)), ['OpenAI Chat', 'OpenAI Responses', 'Anthropic Messages'], '界面上的协议名');
  // 一条也没有（没装 model-router 也不算故障）给提示；某一路读不到写进 problems。
  const local = fixture();
  assert.deepEqual(await models.targets(local.members, local.ask, pageCoda({ directory: Object.assign(new Error('没有协议'), { code: 'not_found' }) }), local.join),
    { targets: [], hint: models.NO_MODEL, problems: [] });
  const broken = fixture({ replies: { 'models.targets': new Error('模块没有回应') } });
  const failed = await models.targets(broken.members, broken.ask, pageCoda({ directory: new Error('桥断了') }), broken.join);
  assert.deepEqual(failed.problems.map(one => one.message).sort(), ['读不到模型来源：桥断了', '读不到空间里的模型服务：模块没有回应']);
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
  const ask = async (m, type) => { asked.push([m.id, type]); return type === 'models.targets' ? [service(CHAT, SVC, X, 'Magpie', { offline: away }), service(RESPONSES, SVC3, X, 'Resp', { offline: away }), service(CHAT, SVC2, Y, '无名')]
    : { announced: [], received: [], truncated: false }; };
  const join = holder => members.push(holder);
  const machines = [{ id: X, spec: { name: 'Mac Studio' }, status: { offline: false } }];
  const coda = pageCoda({ machines, queries: { [`${X} list`]: input => ({ grants: input.limit === 1 ? [] : input.resource.kind === CHAT ? [modelGrant('gx', { resource: { kind: CHAT, id: SVC, holder: X } })] : [] }) } });
  const read = await models.targets(members, ask, coda, join);
  assert.deepEqual(members.slice(1), [{ id: X, name: 'Mac Studio', loaded: false, offline: true }], '离线标记来自服务列表');
  assert.deepEqual(read.targets.map(t => [t.memberId, t.name]), [[X, 'Magpie'], [X, 'Resp']]);
  assert.equal(models.unavailable(read.targets[0], members[1]), models.HOLDER_OFFLINE);
  members[1].offline = false; // 页面按机器目录重读离线后
  assert.equal(models.unavailable(read.targets[0], members[1]), null);
  // 详情读取：X 已在成员里，直接读它的授权簿。
  const reads = await models.list(members, ask, coda, join);
  assert.deepEqual(reads[X].modelGrants.grants.map(g => g.grantId), ['gx']);
  assert.equal(reads[X].modelGrants.titles[SVC], 'Magpie');
  assert.equal(members.length, 2, '不重复补');
  // 一开始就只读详情（没开过表单）也一样补进 X。
  const fresh = [member('mac-b', [channel('b1', PAL, PAL_B)])];
  away = false;
  const direct = await models.list(fresh, ask, coda, holder => fresh.push(holder));
  assert.deepEqual([fresh.map(m => m.id), direct[X].modelGrants.grants.map(g => g.grantId)], [['mac-b', X], ['gx']]);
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

test('原生模型服务：签发、查回、核对与撤销都发往服务的持有机（这里是 B），payload 是 { kind: 接口名, id: 服务 UUID, holder }；有效才发 v2 通知（api、target 对应这个服务），撤销后撤回', async () => {
  const native = (grantId, over = {}) => modelGrant(grantId, { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, ...over });
  const f = fixture({ replies: { 'models.announce': input => ({ grantId: input.grantId, state: 'announced' }), 'models.unannounce': input => ({ grantId: input.grantId, state: 'retracted' }) } });
  const b = f.members[1];
  const coda = pageCoda({ calls: { issue: input => modelGrant('g5', { resource: input.resource }), revoke: native('g5', { state: 'revoked' }) },
    queries: { get: ({ grantId }) => native(grantId), 'lookup-request': { status: 'found', operation: 'issue', outcome: { result: native('g6') } } } });
  const issued = await models.grant({ member: b, members: f.members, friend: f.pal, target: { kind: CHAT, id: SVC, name: 'Magpie' }, requestId: 'r-n1' }, f.ask, coda);
  assert.deepEqual(coda.log.calls, [[{ kind: RG, id: 'mac-b' }, 'issue', { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use' }, { id: 'r-n1' }]]);
  assert.equal(issued.grantId, 'g5');
  const notice = { grantId: 'g5', api: CHAT, target: { kind: CHAT, id: SVC, holder: 'mac-b' }, displayName: 'Magpie', friend: PAL };
  assert.deepEqual(f.asked.filter(([, type]) => type === 'models.announce').map(([, , input]) => input), [notice]);
  const found = await models.lookup({ member: b, requestId: 'r-n2', issued: { members: f.members, friend: f.pal, name: 'Magpie' } }, f.ask, coda);
  assert.equal(found.outcome.grantId, 'g6');
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => [ref.kind, ref.id, op, input]),
    [[RG, 'mac-b', 'get', { grantId: 'g5' }], [RG, 'mac-b', 'lookup-request', { requestId: 'r-n2' }], [RG, 'mac-b', 'get', { grantId: 'g6' }]], '签发后先向持有机查回再发通知');
  assert.equal(f.asked.filter(([, type]) => type === 'models.announce').at(-1)[2].api, CHAT);
  assert.equal((await models.revoke({ member: b, grant: native('g5'), requestId: 'r-n3' }, coda)).state, 'revoked');
  assert.deepEqual(coda.log.calls.at(-1), [{ kind: RG, id: 'mac-b' }, 'revoke', { grantId: 'g5' }, { id: 'r-n3' }]);
  models.retract({ members: f.members, grant: native('g5') }, f.ask);
  assert.deepEqual(f.asked.filter(([, type]) => type === 'models.unannounce').map(([id, , input]) => [id, input]), [['mac-a', { grantId: 'g5' }], ['mac-b', { grantId: 'g5' }]]);
});

test('签发：在持有机 A 的 coda/resource-grant@1 上 issue（model-use，调用 id 即 requestId），再经在线网关 B 发通知；裸机器绑定的好友当场拒绝、什么也不写', async () => {
  const f = fixture({ replies: { 'models.announce': input => ({ grantId: input.grantId, state: 'announced' }) } });
  const coda = pageCoda({ calls: { issue: input => modelGrant('g1', { resource: input.resource }) }, queries: { get: ({ grantId }) => modelGrant(grantId) } });
  const a = f.members[0];
  const issued = await models.grant({ member: a, members: f.members, friend: f.pal, target: { kind: SOURCE, id: SRC, name: 'Claude 主力' }, requestId: 'r-1' }, f.ask, coda);
  assert.deepEqual(coda.log.calls, [[{ kind: RG, id: 'mac-a' }, 'issue', { resource: { kind: SOURCE, id: SRC, holder: 'mac-a' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use' }, { id: 'r-1' }]]);
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => [ref.id, op, input]), [['mac-a', 'get', { grantId: 'g1' }]], '发通知前先向持有机核对');
  assert.equal(issued.grantId, 'g1');
  assert.ok(['mac-a', 'mac-b'].includes(issued.announcedBy));
  assert.deepEqual(f.asked.map(([, type, input]) => [type, input]), [['models.announce', { grantId: 'g1', api: 'anthropic-messages', target: { kind: SOURCE, id: SRC, holder: 'mac-a' }, displayName: 'Claude 主力', friend: PAL }]]);
  await assert.rejects(models.grant({ member: a, members: f.members, friend: f.bare, target: { kind: SOURCE, id: SRC }, requestId: 'r-2' }, f.ask, coda),
    error => error.refused === true && error.message === models.PERSON_REQUIRED);
  assert.equal(coda.log.calls.length, 1);
  // 网关都明确拒发：授权照样生效，announcedBy 为 null（确实没发）；没收到回执的为 undefined（未知）。
  const refused = fixture({ replies: { 'models.announce': Object.assign(new Error('没有证书'), { refused: true }) } });
  assert.equal((await models.grant({ member: a, members: refused.members, friend: refused.pal, target: { kind: SOURCE, id: SRC }, requestId: 'r-3' }, refused.ask, coda)).announcedBy, null);
  const lost = fixture({ replies: { 'models.announce': new Error('超时') } });
  assert.equal((await models.grant({ member: a, members: lost.members, friend: lost.pal, target: { kind: SOURCE, id: SRC }, requestId: 'r-4' }, lost.ask, coda)).announcedBy, undefined);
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
    send: body => models.grant({ member: a, members: f.members, friend: f.pal, target: { kind: SOURCE, id: SRC, name: 'Claude' }, requestId: body.requestId }, f.ask, coda),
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

test('列表与投影：A 的模型授权（三种接口与来源按资源种类各读，原生服务与来源同列）与各台 models.list 的通知投成「模型」行：已通知为可用、没通知为发现同步待补、已撤、持有机离线；收到的通知成 TA 授给我的一行', async () => {
  const notice = { v: 2, issuerRoot: ME, grantId: 'g1', api: 'anthropic-messages', target: { kind: SOURCE, id: SRC, holder: 'mac-a' }, capability: 'model-use', displayName: 'Claude 主力', bridge: 'br', to: PAL };
  const received = { ...notice, grantId: 'g7', target: { kind: SOURCE, id: SRC, holder: 'their-a' }, issuerRoot: PAL, from: PAL, gateway: PAL_B, channel: { node: 'b1', peerNode: null } };
  const nativeNotice = { ...notice, grantId: 'g4', api: CHAT, target: { kind: CHAT, id: SVC, holder: 'mac-a' }, displayName: 'Magpie' };
  const f = fixture({ replies: { 'models.targets': [service(CHAT, SVC, 'mac-a', 'Magpie')], 'mac-a models.list': { announced: [], received: [], truncated: false },
    'mac-b models.list': { announced: [notice, nativeNotice], received: [received], truncated: false } } });
  const native = modelGrant('g4', { resource: { kind: CHAT, id: SVC, holder: 'mac-a' } });
  const coda = pageCoda({ directory: [source(SRC, 'mac-a', { name: 'Claude 主力' })],
    queries: { 'mac-a list': { grants: [modelGrant('g1'), modelGrant('g2'), modelGrant('g3', { state: 'revoked' }), { ...modelGrant('gs'), capability: 'session-read' }, native] } } });
  const reads = await models.list(f.members, f.ask, coda, f.join);
  const kinds = [CHAT, RESPONSES, ANTHROPIC, SOURCE];
  assert.deepEqual(coda.log.queries.map(([ref, op, input]) => [ref.id, op, input]).sort(),
    ['mac-a', 'mac-b'].flatMap(id => kinds.map(kind => [id, 'list', { resource: { kind }, limit: 100 }])).sort());
  const { friends } = projectResources({ members: f.members, friends: f.friends, reads });
  const mine = friends.find(g => g.key === f.pal.key);
  assert.deepEqual(mine.out.model.map(r => [r.grantId, r.status, r.resource.kind, r.resource.name, r.actions]).sort(),
    [['g1', 'active', SOURCE, 'Claude 主力', ['revoke']], ['g2', 'catalog_pending', SOURCE, 'Claude 主力', ['revoke', 'announce']], ['g3', 'revoked', SOURCE, 'Claude 主力', []],
      ['g4', 'active', CHAT, 'Magpie', ['revoke']]], 'Level 79 读出的原生授权（不带 conditions）改不了范围，来源记录也不行');
  assert.equal(mine.out.model.find(r => r.grantId === 'g2').raw.discovery, 'missing');
  assert.deepEqual(mine.in.model.map(r => [r.grantId, r.status, r.resource.holder, r.resource.name]), [['g7', 'active', 'their-a', 'Claude 主力']]);
  // A 离线：授权簿读不到，models.list 也不问它。
  const down = fixture({ offline: { a: true }, replies: { 'models.list': { announced: [], received: [], truncated: false } } });
  const offlineReads = await models.list(down.members, down.ask, pageCoda(), down.join);
  assert.equal(offlineReads['mac-a'].modelGrants.error.code, 'holder_offline');
  assert.deepEqual(down.asked.map(([id, type]) => [id, type]), [['mac-b', 'models.targets'], ['mac-b', 'models.list']]);
});

test('旧宿主（API Level 78）的授权簿不认原生种类：来源授权照读、照列、照撤，不把整台标成读取失败；别的原因只有几种没读成的，读成的照列、没读成的按读取故障报', async () => {
  const f = fixture({ replies: { 'models.list': { announced: [], received: [], truncated: false } } });
  const coda = pageCoda({ queries: { 'mac-a list': input => { oldSchema(input); return { grants: [modelGrant('g1')] }; }, revoke: undefined },
    calls: { revoke: modelGrant('g1', { state: 'revoked' }) } });
  const reads = await models.list(f.members, f.ask, coda, f.join);
  assert.equal(reads['mac-a'].modelGrants.error, undefined);
  assert.deepEqual([reads['mac-a'].modelGrants.grants.map(g => g.grantId), reads['mac-a'].modelGrants.unread], [['g1'], undefined]);
  const project = value => projectResources({ members: f.members, friends: f.friends, reads: value });
  const { friends, problems } = project(reads);
  const [row] = friends.find(g => g.key === f.pal.key).out.model;
  assert.deepEqual([row.grantId, row.status, row.actions, problems], ['g1', 'catalog_pending', ['revoke', 'announce'], []]);
  assert.equal((await models.revoke({ member: f.members[0], grant: row.raw, requestId: 'r-old' }, coda)).state, 'revoked');
  assert.deepEqual(coda.log.calls, [[{ kind: RG, id: 'mac-a' }, 'revoke', { grantId: 'g1' }, { id: 'r-old' }]]);
  // 新宿主上只有一种没读成：读成的照列，那一种按读取故障报（页面另把它上次的行标待核实留着）。
  const flaky = pageCoda({ queries: { 'mac-a list': input => { if (input.resource.kind === RESPONSES) throw Object.assign(new Error('超时'), { code: 'timeout' }); return { grants: input.resource.kind === SOURCE ? [modelGrant('g1')] : [] }; } } });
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
    send: body => models.grant({ member: a, members: f.members, friend: f.pal, target: { kind: SOURCE, id: SRC, name: 'Claude' }, requestId: body.requestId }, f.ask, coda),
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

// ---- 按型号授权（宿主 API Level 80 起）：conditions、update-scope、型号列表、粘贴引用与旧宿主 ----

test('按型号授权 · 签发：原生服务带 conditions——全部型号是 {}，指定型号是 { models }；不给 conditions（来源记录、旧宿主）就不带', async () => {
  const f = fixture({ replies: { 'models.announce': input => ({ grantId: input.grantId, state: 'announced' }) } });
  const b = f.members[1];
  const coda = pageCoda({ calls: { issue: input => modelGrant('g1', { resource: input.resource, conditions: input.conditions }) }, queries: { get: ({ grantId }) => modelGrant(grantId) } });
  const issue = (conditions, requestId) => models.grant({ member: b, members: f.members, friend: f.pal, target: { kind: CHAT, id: SVC, name: 'Magpie' }, conditions, requestId }, f.ask, coda);
  await issue({}, 'r-all');
  await issue({ models: ['gpt-x', 'strata/qwen4'] }, 'r-some');
  await issue(undefined, 'r-none');
  const base = { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'model-use' };
  assert.deepEqual(coda.log.calls.map(([ref, op, input, options]) => [ref.id, op, input, options]), [
    ['mac-b', 'issue', { ...base, conditions: {} }, { id: 'r-all' }],
    ['mac-b', 'issue', { ...base, conditions: { models: ['gpt-x', 'strata/qwen4'] } }, { id: 'r-some' }],
    ['mac-b', 'issue', base, { id: 'r-none' }],
  ]);
});

test('宿主自动发通知 · Level 80（原生服务授权读出带 conditions）：签发、查回命中都核对现态、有效才给回 info，不发 v2；撤销与撤回通知也不动；Level 79 与来源记录照旧发', async () => {
  const native = (grantId, over = {}) => modelGrant(grantId, { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, ...over });
  const f = fixture({ replies: { 'models.announce': input => ({ grantId: input.grantId, state: 'announced' }), 'models.unannounce': input => ({ grantId: input.grantId, state: 'retracted' }) } });
  const b = f.members[1], a = f.members[0];
  const coda = pageCoda({ calls: { issue: input => native('g80', { conditions: input.conditions }), revoke: native('g80', { state: 'revoked', conditions: {} }) },
    queries: { get: ({ grantId }) => native(grantId), 'lookup-request': { status: 'found', operation: 'issue', outcome: { result: native('g81', { conditions: { models: ['gpt-x'] } }) } } } });
  const target = { kind: CHAT, id: SVC, name: 'Magpie' };
  const issued = await models.grant({ member: b, members: f.members, friend: f.pal, target, conditions: {}, requestId: 'r-80' }, f.ask, coda);
  assert.deepEqual([issued.grantId, issued.info, issued.notice, issued.announcedBy], ['g80', '好友的 Coda 升级后，会在模型服务列表里直接看到这项服务，勾上就能用', undefined, undefined]);
  const found = await models.lookup({ member: b, requestId: 'r-81', issued: { members: f.members, friend: f.pal, name: 'Magpie' } }, f.ask, coda);
  assert.equal(found.outcome.info, issued.info);
  assert.deepEqual(coda.log.queries.map(([, op]) => op), ['get', 'lookup-request', 'get'], '签发与查回命中都先向持有机核对现态');
  assert.equal((await models.revoke({ member: b, grant: native('g80', { conditions: {} }), requestId: 'r-82' }, coda)).state, 'revoked');
  models.retract({ members: f.members, grant: native('g80', { conditions: {} }) }, f.ask);
  models.retract({ members: f.members, grant: native('g80', { conditions: { models: ['gpt-x'] } }) }, f.ask);
  assert.deepEqual(f.asked, [], '一条 v2 通知都没发、没撤');
  assert.equal(models.hostAnnounces(native('g80', { conditions: {} })), true);
  assert.equal(models.hostAnnounces(native('g79')), false, 'Level 79 或判断不了（不带 conditions）');
  assert.equal(models.hostAnnounces(modelGrant('gs')), false, '来源记录不带 conditions');
  // Level 79：回执不带 conditions，照旧核对、发通知、撤回。
  const old = pageCoda({ calls: { issue: input => native('g79', { resource: input.resource }) }, queries: { get: ({ grantId }) => native(grantId) } });
  const legacy = await models.grant({ member: b, members: f.members, friend: f.pal, target, requestId: 'r-79' }, f.ask, old);
  assert.ok(['mac-a', 'mac-b'].includes(legacy.announcedBy));
  assert.equal(legacy.info, '好友用的是新版 Coda 时，要等这台持有机升级后才能直接使用；旧版好友仍可经 model-router 使用');
  assert.deepEqual(f.asked.map(([, type]) => type), ['models.announce']);
  models.retract({ members: [a, b], grant: native('g79') }, f.ask);
  assert.deepEqual(f.asked.filter(([, type]) => type === 'models.unannounce').map(([id]) => id), ['mac-a', 'mac-b'], 'Level 79 照旧请各台撤回');
  // 来源记录：即使宿主是 Level 80，来源的通知照旧。
  const source = pageCoda({ calls: { issue: input => modelGrant('gs1', { resource: input.resource }) }, queries: { get: ({ grantId }) => modelGrant(grantId) } });
  await models.grant({ member: a, members: f.members, friend: f.pal, target: { kind: SOURCE, id: SRC, name: 'Claude 主力' }, requestId: 'r-s' }, f.ask, source);
  assert.equal(f.asked.filter(([, type]) => type === 'models.announce').length, 2);
});

test('宿主自动发通知 · 签发回执丢失期间授权被撤销：查回拿到 active 回执，仍按持有机此刻的状态核对——已撤销就不给 info（不显示成功说明），Level 80 与 Level 79 一样', async t => {
  for (const conditions of [{}, undefined]) {
    const grantOf = over => modelGrant('g1', { resource: { kind: CHAT, id: SVC, holder: 'mac-b' }, ...(conditions ? { conditions } : {}), ...over });
    const one = issuing(t, { issue: unknownWrite, get: () => grantOf({ state: 'revoked', revokedAt: 5 }), lookup: () => ({ status: 'found', operation: 'issue', outcome: { result: grantOf() } }) });
    const entry = await one.submit();
    await one.writes.lookup(entry.pending.requestId);
    assert.deepEqual([entry.pending.state, entry.pending.outcome.state, entry.pending.outcome.info], ['done', 'revoked', undefined], JSON.stringify(conditions));
    assert.match(entry.pending.outcome.notice, /已撤销/);
    assert.deepEqual(one.announced(), []);
  }
});

test('宿主自动发通知 · 投影：带 conditions 的原生授权一律可用（不看页面发的通知、没有补发）；不带的（Level 79）与来源记录没通知照旧待补；收到的原生旧 v2 通知不成行，只给好友标 nativeNotices', () => {
  const f = fixture();
  const native80 = modelGrant('g80', { resource: { kind: CHAT, id: SVC, holder: 'mac-a' }, conditions: {} }), native79 = modelGrant('g79', { resource: { kind: CHAT, id: SVC2, holder: 'mac-a' } });
  const nativeIn = { v: 2, issuerRoot: PAL, grantId: 'gi1', api: CHAT, target: { kind: CHAT, id: SVC, holder: 'their-a' }, capability: 'model-use', displayName: 'TA 的服务', bridge: 'br', from: PAL, gateway: PAL_B, channel: { node: 'b1', peerNode: null } };
  const sourceIn = { ...nativeIn, grantId: 'gi2', api: ANTHROPIC, target: { kind: SOURCE, id: SRC, holder: 'their-a' }, displayName: 'TA 的来源' };
  const reads = { 'mac-a': { modelGrants: { grants: [native80, native79, modelGrant('gs')], titles: {} } }, 'mac-b': { models: { announced: [], received: [nativeIn, sourceIn], truncated: false } } };
  const { friends } = projectResources({ members: f.members, friends: f.friends, reads });
  const mine = friends.find(g => g.key === f.pal.key);
  assert.deepEqual(mine.out.model.map(r => [r.grantId, r.status, r.actions]).sort(), [['g79', 'catalog_pending', ['revoke', 'announce']], ['g80', 'active', ['revoke', 'restrict']], ['gs', 'catalog_pending', ['revoke', 'announce']]]);
  assert.equal(mine.out.model.find(r => r.grantId === 'g80').raw.discovery, undefined);
  assert.deepEqual(mine.in.model.map(r => r.grantId), ['gi2'], '原生接口的旧通知不成行');
  assert.equal(mine.nativeNotices, true);
  const none = projectResources({ members: f.members, friends: f.friends, reads: { 'mac-b': { models: { announced: [], received: [sourceIn], truncated: false } } } });
  assert.equal(none.friends.find(g => g.key === f.pal.key).nativeNotices, false);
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
  assert.equal(models.scopeBlocked(CHAT, 'mac-b'), null, '别的拒绝不当成旧宿主');
  // 查回改范围：lookup-request 命中的就是改后的授权，不发通知。
  const looking = pageCoda({ queries: { 'lookup-request': { status: 'found', operation: 'update-scope', outcome: { result: answered } } } });
  assert.deepEqual(await models.lookup({ member: f.members[1], requestId: 'r-u1' }, f.ask, looking), { status: 'found', operation: 'update-scope', outcome: answered });
  assert.deepEqual(f.asked, []);
});

test('按型号授权 · 支不支持只认只读信号：授权簿读出的原生 model-use 授权带 conditions 是 Level 80、不带是 Level 79，没有原生授权的不确定；写被拒（哪怕是 invalid_input）都不记', async () => {
  const f = fixture();
  const on = (holder, over = {}) => modelGrant(`g-${holder}`, { resource: { kind: CHAT, id: SVC, holder }, ...over });
  const listing = { 'h79 list': { grants: [on('h79')] }, 'h80 list': { grants: [on('h80', { conditions: {} })] }, 'hsrc list': { grants: [modelGrant('g-src')] } };
  // 载入时按种类的探测（targets）与详情的列表（list）都是只读信号。
  const members = [member('hq', []), ...['h79', 'h80', 'hsrc', 'hnone'].map(id => member(id, [], { loaded: false }))];
  await models.targets(members, async () => ['h79', 'h80', 'hsrc', 'hnone'].map(id => service(CHAT, SVC, id, id)), pageCoda({ queries: listing }), () => {});
  assert.deepEqual(['h79', 'h80', 'hsrc', 'hnone'].map(models.hostScope), ['legacy', 'scoped', null, null], '来源记录的授权不算信号');
  assert.equal(models.scopeBlocked(CHAT, 'H79'), models.OLD_HOST);
  assert.equal(models.scopeBlocked(CHAT, 'h80'), null);
  assert.equal(models.scopeBlocked(CHAT, 'hnone'), null, '不确定：照常可按型号');
  assert.equal(models.scopeBlocked(SOURCE, 'h80'), models.SOURCE_ALL);
  await models.list([member('hlist', [], { loaded: false })], f.ask, pageCoda({ queries: { 'hlist list': ({ resource }) => ({ grants: resource.kind === CHAT ? [on('hlist', { conditions: { models: ['a'] } })] : [] }) } }), () => {});
  assert.equal(models.hostScope('hlist'), 'scoped');
  // 写被拒：Level 80 的普通 invalid_input、不确定的台带 conditions 被拒，都不记。
  const refusing = pageCoda({ calls: { issue: Object.assign(new Error('conditions 不合声明的条件'), { code: 'invalid_input', effects: 'none' }) } });
  for (const id of ['h80', 'hnone']) {
    await assert.rejects(models.grant({ member: member(id, [], { loaded: false }), members: f.members, friend: f.pal, target: { kind: CHAT, id: SVC }, conditions: { models: ['x'] }, requestId: `r-${id}` }, f.ask, refusing),
      error => error.refused === true && error.code === 'invalid_input');
  }
  assert.deepEqual([models.hostScope('h80'), models.hostScope('hnone')], ['scoped', null]);
  // 写成了的回执也是信号：不带 conditions 签成（只有 Level 79 收）就是 Level 79。
  const bare = pageCoda({ calls: { issue: input => on('hbare', input.conditions ? { conditions: input.conditions } : {}) }, queries: { get: () => on('hbare') } });
  await models.grant({ member: member('hbare', [], { loaded: false }), members: f.members, friend: f.pal, target: { kind: CHAT, id: SVC }, requestId: 'r-bare' }, f.ask, bare);
  assert.equal(models.hostScope('hbare'), 'legacy');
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

test('按型号授权 · 粘贴引用：coda://<接口名>/<UUID>?model=<型号> 认三种接口，UUID 小写、型号经 URL 解码（%2F 是 /）；别的不认', () => {
  assert.deepEqual(models.parseRef(`coda://openai-completions/${SVC.toUpperCase()}?model=strata%2Fqwen4-35b-a3b-ud-iq4-xs`),
    { kind: CHAT, id: SVC, model: 'strata/qwen4-35b-a3b-ud-iq4-xs' });
  assert.deepEqual(models.parseRef(`  coda://anthropic-messages/${SVC}?effort=high&model=claude%20x+y  `), { kind: ANTHROPIC, id: SVC, model: 'claude x+y' }, '+ 不当空格');
  assert.deepEqual(models.parseRef(`coda://openai-responses/${SVC}`), { kind: RESPONSES, id: SVC });
  assert.equal(models.parseRef(`coda://gemini-generate/${SVC}?model=x`), null);
  assert.equal(models.parseRef(`coda://openai-completions/not-a-uuid?model=x`), null);
  assert.equal(models.parseRef(`coda://openai-completions/${SVC}?model=%E0%A4%A`), null, '坏编码不认');
  assert.equal(models.parseRef('Magpie'), null);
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

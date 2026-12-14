import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway, RUNTIME_GATEWAY, targetId } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { agentsRecord, agentTargetsRecord } from '../../../plugins/friends/lib/rpc-format.mjs';

test('Core 60 can ask Friends to route a runtime stream', async t => {
  const handlers = new Map();
  const gateway = createAgentGateway({
    handle: async () => ({ dispose() {} }),
    stream: async () => ({ dispose() {} }),
    protocols: { register(kind, key, handler) {
      const name = `${kind}/${key}`;
      handlers.set(name, handler);
      return { dispose: () => handlers.delete(name) };
    } },
    get: async () => null,
    put: async () => ({ id: 'gateway-record', owner: 'project-machine' }),
  });
  t.after(() => gateway.stop());
  await gateway.start();

  const route = handlers.get(`${RUNTIME_GATEWAY}/route`);
  assert.equal(typeof route, 'function', 'Core 60 needs the Friends route participant');
  assert.equal(await route({ record: { kind: RUNTIME_GATEWAY, id: 'gateway-record' },
    caller: { machine: 'project-machine', role: 'client' }, stream: 'runtime-out', input: { target: 'unknown' } }), null);
});

const key = digit => 'ed25519:' + digit.repeat(64);
const borrower = key('a'), borrowerMachine = key('b'), lender = key('c'), lenderMachine = key('d');
const grant = '11111111-1111-4111-8111-111111111111', runtime = '22222222-2222-4222-8222-222222222222';
const bridge = '33333333-3333-4333-8333-333333333333', gateway = '44444444-4444-4444-8444-444444444444';
const target = targetId(lenderMachine, grant + '\0' + runtime);
const channel = 'link:studio', scope = 'tailnet/work';
const spec = { plugin: 'claude', agent: 'claude-sdk', friendMcp: true, isolatedRuntime: {
  v: 1, target: runtime, agent: 'claude-sdk', title: 'Claude SDK', models: [], defaultModel: '', efforts: [], isolated: true,
} };

// 只接本机 Accord 已验签的目录和 Core 的 catalog / route，不开真实运行时。
async function borrow(t, { legacy = false, bound = false } = {}) {
  const friend = { node: channel, scope, author: lender, machine: lenderMachine, bound, certified: true };
  const accord = { spec: { author: borrower }, status: { certificate: { key: borrowerMachine, active: true }, friends: [friend] } };
  const offer = legacy
    ? agentsRecord({ holder: lenderMachine, bridge, grantee: borrowerMachine, agents: [{ grant, spec }] })
    : agentTargetsRecord({ holder: lenderMachine, bridge, gateway, machineName: 'Studio', subject: { kind: 'rootAuthor', key: borrower },
      agents: [{ grant, agent: '55555555-5555-4555-8555-555555555555', label: 'Studio', spec: { ...spec, delegatedRuntime: true, isolatedOnly: true } }] });
  const records = [{ ...offer, author: lenderMachine, local: false, version: 1 }];
  const record = { kind: RUNTIME_GATEWAY, id: 'gateway-record' }, caller = { machine: 'project-machine' };
  let catalog, route;
  const agentGateway = createAgentGateway({
    get: async () => accord, put: async () => ({ id: record.id, owner: caller.machine }),
    handle: async (_kind, _operation, fn) => { catalog = fn; },
    protocols: { register(_kind, _operation, fn) { route = fn; } },
  }, { pages: async ({ kind }) => ({ records: records.filter(row => row.kind === kind) }), timers: { setInterval() {} } });
  t.after(() => agentGateway.stop());
  await agentGateway.start();
  return { friend, accord, records, refresh: agentGateway.refresh, borrowed: agentGateway.targets,
    ids: async () => (await catalog({}, { caller: { ...caller, parent: record } })).targets.map(one => one.id),
    route: (renew = false, id = target) => route({ record, caller, stream: 'runtime-out', input: { target: id }, renew }) };
}

test('出借方个人证书失效不打断已有连接，目录刷新后仍可发现、连接和续连，撤回后失效', async t => {
  const h = await borrow(t, { bound: true });
  const expected = { friend: { channel, scope, kind: RUNTIME_GATEWAY, id: gateway }, search: { target } };
  assert.deepEqual(await h.route(), expected);
  h.friend.bound = false;
  assert.deepEqual(await h.route(true), expected);
  await h.refresh();
  assert.deepEqual(await h.ids(), [target]);
  assert.deepEqual(h.borrowed().map(one => one.grant), [grant]);
  assert.deepEqual(await h.route(), expected);
  assert.deepEqual(await h.route(true), expected);
  h.records.length = 0;
  await h.refresh();
  assert.deepEqual(await h.ids(), []);
  assert.equal(await h.route(), null);
  assert.equal(await h.route(true), null);
});

test('只保留出借机器绑定时，开流和续连都复核原通道、范围、机器及借用人', async t => {
  const h = await borrow(t);
  assert.deepEqual(await h.ids(), [target]);
  for (const patch of [{ node: 'link:other' }, { scope: 'tailnet/other' }, { machine: key('e') }, { machine: null },
    { conflict: true }, { certified: false }, { certified: null }, { certified: undefined }, { author: null }]) {
    h.accord.status.friends = [{ ...h.friend, ...patch }];
    assert.equal(await h.route(), null, Object.keys(patch)[0]);
    assert.equal(await h.route(true), null, Object.keys(patch)[0]);
  }
  h.accord.status.friends = [];
  assert.equal(await h.route(true), null);
  h.accord.status.friends = [h.friend];
  h.accord.spec.author = key('f');
  assert.equal(await h.route(true), null);
  h.accord.spec.author = borrower;
  h.accord.status.certificate.active = false;
  assert.equal(await h.route(), null);
  assert.equal(await h.route(true), null);
  await h.refresh();
  assert.deepEqual(await h.ids(), []);
});

test('只有机器公钥的待互认通道、冲突、拉黑、错签发机或错受众均不能进入借入目录', async t => {
  const h = await borrow(t);
  assert.deepEqual(await h.ids(), [target]);
  for (const patch of [{ certified: null }, { certified: false }, { certified: undefined }, { author: null }, { author: 'bad' },
    { conflict: true }, { machine: null }, { machine: key('e') }]) {
    h.accord.status.friends = [{ ...h.friend, ...patch }];
    await h.refresh();
    assert.deepEqual(await h.ids(), [], Object.keys(patch)[0]);
  }
  h.accord.status.friends = [h.friend];
  h.records[0].audience = [borrowerMachine];
  await h.refresh();
  assert.deepEqual(await h.ids(), []);
  h.records[0].audience = [borrower];
  h.records[0].body.holder = key('e');
  await h.refresh();
  assert.deepEqual(await h.ids(), []);
});

test('托管出借用实际持有机定位目标，出借侧接入机个人证书失效后仍复核这台接入机', async t => {
  const h = await borrow(t);
  const holder = key('e'), hosted = targetId(holder, grant + '\0' + runtime);
  h.records[0].body.agents[0].spec.lender = { author: holder, name: 'Office' };
  await h.refresh();
  assert.deepEqual(await h.ids(), [hosted]);
  const [row] = h.borrowed();
  assert.deepEqual(row.lender, { machine: holder, name: 'Office' });
  assert.deepEqual(row.gateway, { machine: lenderMachine, channel });
  assert.deepEqual(await h.route(false, hosted), { friend: { channel, scope, kind: RUNTIME_GATEWAY, id: gateway }, search: { target: hosted } });
  h.friend.machine = holder;
  assert.equal(await h.route(true, hosted), null);
  await h.refresh();
  assert.deepEqual(await h.ids(), []);
});

test('旧版按机器借出的直连目标仍只给原借用机器', async t => {
  const h = await borrow(t, { legacy: true });
  assert.deepEqual(await h.ids(), [target]);
  assert.deepEqual(await h.route(), { friend: { channel, scope, kind: 'coda/agent-runtime@1', id: runtime }, search: {} });
  h.accord.status.certificate.key = key('f');
  assert.equal(await h.route(true), null);
  await h.refresh();
  assert.deepEqual(await h.ids(), []);
});

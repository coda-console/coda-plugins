// Core 把 route 的 null 当撤权、立刻结束借用连接，抛错（非 forbidden）当这次答不上、连接放行。
// 插件宿主重启后模块刚激活、首次目录还没算完时，网关只能答不上。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway, RUNTIME_GATEWAY } from '../../../plugins/friends/lib/agent-gateway.mjs';

const MACHINE = 'project-machine', RECORD = 'gateway-record';
const gatewayRecord = { kind: RUNTIME_GATEWAY, id: RECORD };
const localCatalogCaller = { machine: MACHINE, parent: gatewayRecord };
const unavailable = { code: 'service_unavailable', effects: 'none' };
const forbidden = { code: 'forbidden', effects: 'none' };
const request = (extra = {}) => ({ record: gatewayRecord,
  caller: { machine: MACHINE }, stream: 'runtime-out', input: { target: 'unknown' }, ...extra });

// `get`、`put` 决定首次 refresh 停在哪一步。
async function activating(t, { get = async () => null, put = async () => ({ id: RECORD, owner: MACHINE }) } = {}) {
  let catalogHandler, route;
  const lent = [];
  const gateway = createAgentGateway({
    handle: async (_kind, operation, handler) => {
      if (operation === 'catalog') catalogHandler = handler;
      return { dispose() {} };
    },
    protocols: { register(_kind, _key, handler) { route = handler; return { dispose() {} }; } },
    error: (code, message, options) => Object.assign(new Error(message), { code, effects: options?.effects }),
    get, put,
  }, { log: () => {}, lendRoute: one => { lent.push(one); return { runtime: { id: 'native' } }; } });
  t.after(() => gateway.stop());
  const started = gateway.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof catalogHandler, 'function');
  assert.equal(typeof route, 'function');
  const catalog = async (caller = localCatalogCaller, record = gatewayRecord) =>
    catalogHandler({}, record === undefined ? { caller } : { record, caller });
  return { gateway, catalog, route, started, lent };
}

function held(value) {
  let release;
  const promise = new Promise(resolve => { release = () => resolve(value); });
  return { call: () => promise, release };
}

for (const [step, gate, value] of [['目录还在计算', 'get', null], ['网关记录还在写入', 'put', { id: RECORD, owner: MACHINE }]]) {
  test(`首次 refresh 完成前（${step}）route 与本机 Core catalog 均答 service_unavailable，不误判撤权；完成后才按授权回答`, async t => {
    const first = held(value);
    const { catalog, route, started, lent } = await activating(t, { [gate]: first.call });
    assert.notEqual(await route(request({ renew: true })).catch(error => error), null, '复核时答 null 会让 Core 结束连接');
    await assert.rejects(route(request()), unavailable);
    await assert.rejects(route(request({ renew: true })), unavailable);
    await assert.rejects(route(request({ renew: true, caller: { friend: { machine: 'friend-machine' } } })), unavailable);
    await assert.rejects(catalog(), unavailable, '本机 Core 查询 catalog 在未就绪时不能误抛 forbidden 撤权');
    await assert.rejects(catalog(localCatalogCaller, undefined), unavailable);
    await assert.rejects(catalog({ machine: MACHINE, plugin: 'other', parent: gatewayRecord }), forbidden);
    await assert.rejects(catalog({ machine: MACHINE }), forbidden);
    assert.equal(lent.length, 0);

    first.release();
    await started;
    assert.deepEqual(await catalog(), { targets: [] });
    await assert.rejects(catalog({ machine: 'other-machine', parent: gatewayRecord }), forbidden);
    assert.equal(await route(request({ renew: true })), null, '就绪后查不到授权仍答 null');
    assert.deepEqual(await route(request({ renew: true, caller: { friend: { machine: 'friend-machine' } } })), { runtime: { id: 'native' } });
  });
}

test('首次目录没读出来时 route 与本机 Core catalog 一直答不上，下一次读成功后恢复回答', async t => {
  let broken = true;
  const { gateway, catalog, route, started } = await activating(t, { get: async () => {
    if (broken) throw Object.assign(new Error('读不到'), { code: 'service_unavailable' });
    return null;
  } });
  await started;
  await assert.rejects(route(request({ renew: true })), unavailable);
  await assert.rejects(catalog(), unavailable);
  broken = false;
  await gateway.refresh();
  assert.deepEqual(await catalog(), { targets: [] });
  assert.equal(await route(request({ renew: true })), null);
});

test('首次网关记录写入失败时 route 与本机 Core catalog 答不上，下一次写成功后恢复回答', async t => {
  let broken = true;
  const { gateway, catalog, route, started } = await activating(t, { put: async () => {
    if (broken) throw Object.assign(new Error('写不进'), { code: 'service_unavailable' });
    return { id: RECORD, owner: MACHINE };
  } });
  await started;
  await assert.rejects(route(request({ renew: true })), unavailable);
  await assert.rejects(catalog(), unavailable);
  broken = false;
  await gateway.refresh();
  assert.deepEqual(await catalog(), { targets: [] });
  assert.equal(await route(request({ renew: true })), null);
});

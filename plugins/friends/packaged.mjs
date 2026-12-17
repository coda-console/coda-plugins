// 仅隔离装配。旧宿主会把清单中的 friendStreams 直接路由到插件，生产入口仍是 main.mjs。
import { randomUUID } from 'node:crypto';
import * as protocol from '@coda-console/protocol/friend-packaged-access-v1';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import * as friends from './main.mjs';
import { createAddressPublisher } from './lib/packaged-address.mjs';
import { createPackagedProvider } from './lib/packaged-provider.mjs';
import { createPackagedReceiver, DISCOVERY, INBOUND, KIND, requireThat, supportsProfile } from './lib/packaged-receiver.mjs';

// 仅声明受限转送所需的试行组。来历、互认和持有机核账仍由宿主逐次检查。
export function packagedManifest(base) {
  const kind = records.host.name;
  return { ...base, contributes: contributions(base.contributes),
    optionalUses: { ...base.optionalUses, [kind]: [...(base.optionalUses?.[kind] ?? []), 'accept-discovery'] } };
}

function contributions(base) {
  return { ...base, protocols: [...base.protocols, records.gateway],
    protocolImplementations: [...base.protocolImplementations, KIND],
    friendStreams: [...base.friendStreams, ...records.friendStreams] };
}

// 每次登记独占六个处理器；宿主按本次随机 key 派生记录 UUID。旧实例只能撤自己的 key。
async function register(coda, facts, { profile, evidenceFor, signSelected, signLocated, consumeLocate } = {}) {
  // 宿主可在调用处理器前完成互认，登记时就须核本进程的校验器。
  requireThat(supportsProfile(protocol, DISCOVERY), 'unsupported');
  const ref = { kind: KIND, key: randomUUID() };
  const end = new AbortController(), handles = [];
  let record;
  const receiver = createPackagedReceiver({ protocol, facts, profile, signSelected });
  const provider = createPackagedProvider({ protocol, facts, profile, signLocated, consumeLocate, registration: end.signal });
  function handler(name) {
    const inbound = INBOUND.includes(name);
    const receive = inbound ? receiver : provider;
    const origin = inbound ? 'native-owner' : name === 'hint' ? 'holder-management' : 'friend';
    return async (request, ctx) => {
      requireThat(record && !end.signal.aborted && ctx.record?.kind === KIND && ctx.record.id === record.id);
      requireThat(!name.endsWith('-use'), 'unsupported');
      // 普通 ctx 没有当次宿主证据。定位、互认预检由宿主截获，不能从正文或 caller 补证。
      requireThat(ctx.signal instanceof AbortSignal && !ctx.signal.aborted && typeof evidenceFor === 'function');
      requireThat(supportsProfile(protocol, profile), 'unsupported');
      const evidence = evidenceFor(request, ctx);
      requireThat(evidence?.source?.origin === origin && evidence.local?.record?.id === record.id
        && evidence.local.id === record.owner);
      requireThat(evidence.signal instanceof AbortSignal && !evidence.signal.aborted);
      const signal = AbortSignal.any([end.signal, ctx.signal]);
      const { method, headers, body } = request, { pathname, search } = new URL(request.url);
      requireThat(pathname === '/', 'invalid');
      return receive({ kind: KIND, id: record.id, name, method, headers, body, suffix: '', search, signal }, evidence);
    };
  }

  async function dispose() {
    end.abort();
    try {
      await Promise.all(handles.splice(0).map(handle => handle.dispose()));
    } finally {
      if (record) await coda.delete(ref);
    }
  }
  try {
    requireThat(!(await coda.list(KIND, { scope: 'local' })).length, 'conflict');
    for (const name of Object.keys(records.gateway.streams)) handles.push(await coda.stream(KIND, name, handler(name)));
    record = await coda.put(ref, { spec: {}, status: {} });
    protocol.checkShape('UUID', record.id);
    let found = false;
    handles.push(await coda.watch(KIND, ({ type, id }) => {
      if (type === 'ADDED' && id === record.id) found = true;
      else end.abort();
    }, { scope: 'local' }));
    requireThat(found && !end.signal.aborted, 'conflict');
    return { dispose, source: provider.source, addressContext(input, purpose) {
      requireThat(!end.signal.aborted && input.gateways.length === 1 && input.gateways[0].id === record.id);
      requireThat(input.signal instanceof AbortSignal && !input.signal.aborted);
      const context = { ...input, signal: AbortSignal.any([end.signal, input.signal]) };
      if (purpose !== 'publish') return context;
      const { local: { key }, peer: { machine } } = input;
      requireThat(input.local.id === record.owner);
      // 排队期间仍只使用本次登记的 UUID。
      context.gateways = [{ ...input.gateways[0], id: record.id }];
      return createAddressPublisher(coda, facts, key, machine).publish(context);
    } };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// 仅供隔离入口在模块内装配。当前宿主没有交接当次证据与限定能力。
let registration;
export async function start(coda, capabilities) {
  requireThat(!registration, 'conflict');
  registration = register(coda, friends.friendRounds(), capabilities);
  try { return await registration; }
  catch (error) { registration = undefined; throw error; }
}

export async function stop() {
  const active = await registration;
  if (active) {
    registration = undefined;
    await active.dispose();
  }
}

export async function activate(coda) {
  await friends.activate(coda);
  try { return await start(coda); }
  catch (error) { console.error('好友封装助手网关登记失败', error); }
}

export async function deactivate() {
  try { await stop(); } finally { friends.deactivate(); }
}

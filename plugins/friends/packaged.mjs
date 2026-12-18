// 好友封装助手网关（discovery/1）的登记与处理器。正式入口 main.mjs 在好友功能启动后登记，登记失败不影响其余功能。
// 本包要求 engines.coda 88：宿主截获六条网关流的全部来路，只把自己核过的请求连同证据交给本次登记，
// 证据只认宿主说的 caller（ctx.caller.packaged），不从正文、请求头或别的 caller 补证。use 未接，默认不暴露任何候选。
import { randomUUID } from 'node:crypto';
import * as protocol from '@coda-console/protocol/friend-packaged-access-v1';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import * as friends from './main.mjs';
import { createAddressPublisher } from './lib/packaged-address.mjs';
import { createPackagedProvider } from './lib/packaged-provider.mjs';
import { createPackagedReceiver, DISCOVERY, heldResponse, JSON_HEADERS, KIND, requireThat, supportsProfile } from './lib/packaged-receiver.mjs';

// 只受理这三条流。转送流与 use 未接；incoming-discovery 只收宿主截获并核过的 locate 封套。
const origins = { select: 'native-owner', hint: 'holder-management', 'incoming-discovery': 'friend' };
// 宿主自己的交接（Coda 后端 application/packaged-host.mjs）：各占一条流的一种方法。
const hostOps = { offers: ['hint', 'GET'], rounds: ['select', 'GET'], address: ['select', 'POST'] };
const FAILURES = ['gateway_unreachable', 'holder_offline', 'unconfirmed', 'unsupported', 'forbidden', 'limit', 'invalid',
  'timeout', 'cancelled', 'unknown', 'conflict', 'not_found'];
const STATUS = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409, limit: 429, unsupported: 501, timeout: 504 };

const json = value => new Response(JSON.stringify(value), { headers: JSON_HEADERS });

// 宿主为本次请求说的证据。hint 的租期是这次交接本身（ctx.signal），处理只到回执为止；locate 的签答问回宿主，只此一次。
function hostEvidence(coda, ctx) {
  const given = ctx.caller?.packaged;
  if (!given || typeof given !== 'object') return undefined;
  const { op, ...evidence } = structuredClone(given);
  if (op === 'hint') return { ...evidence, signal: AbortSignal.any([ctx.signal]), leaseSignal: ctx.signal, held: true };
  if (op === 'locate') {
    let asked = false;
    return { ...evidence, signal: ctx.signal, async signLocated(answer, signal) {
      requireThat(!asked);
      asked = true;
      const { record } = evidence.local;
      const response = await coda.openStream({ kind: KIND, id: record.id }, 'incoming-discovery', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: protocol.canonical(answer), signal, delegateFriend: record.owner });
      requireThat(response.status === 200);
      const { sig } = await response.json();
      return sig;
    } };
  }
  return Object.hasOwn(hostOps, op) ? { op, ...evidence } : undefined;
}

// 登记的 key 以本进程启动时随机取的代次起头（同一进程里各模块实例共用）：上一代进程退出时没撤下的（异常退出，或
// 退出中撤不下），下一代按来源认出并清掉。
const GENERATION = (globalThis[Symbol.for('coda.friends.packaged.generation')] ??= randomUUID()) + '/';

// 本插件自己的本机记录：本进程的还在登记即冲突，别的进程留下的先撤掉。
async function clearLeftovers(coda) {
  for (const row of await coda.list(KIND, { scope: 'local' })) {
    requireThat(row.plugin === 'friends' && typeof row.key === 'string' && !row.key.startsWith(GENERATION), 'conflict');
    await coda.delete({ kind: KIND, key: row.key });
  }
}

// 每次登记独占六个处理器；宿主按本次随机 key 派生记录 UUID。旧实例只能撤自己的 key。
async function register(coda, facts, { evidenceFor = (_, ctx) => hostEvidence(coda, ctx), signSelected } = {}) {
  // 宿主可在调用处理器前完成互认，登记时就须核本进程的校验器。
  requireThat(supportsProfile(protocol, DISCOVERY), 'unsupported');
  await clearLeftovers(coda);
  const ref = { kind: KIND, key: GENERATION + randomUUID() };
  const end = new AbortController(), handles = [];
  let record;
  const receiver = createPackagedReceiver({ protocol, facts, profile: DISCOVERY, signSelected });
  const provider = createPackagedProvider({ protocol, facts, profile: DISCOVERY, registration: end.signal });
  function handler(name) {
    const receive = name === 'select' ? receiver : provider;
    const origin = origins[name];
    return async (request, ctx) => {
      requireThat(record && !end.signal.aborted && ctx.record?.kind === KIND && ctx.record.id === record.id);
      requireThat(origin, 'unsupported');
      // 普通 ctx 没有当次宿主证据。定位、互认预检与本人证明消费由宿主截获，不能从正文或 caller 补证。
      requireThat(ctx.signal instanceof AbortSignal && !ctx.signal.aborted && typeof evidenceFor === 'function');
      const evidence = evidenceFor(request, ctx);
      if (evidence?.op) {
        requireThat(hostOps[evidence.op][0] === name && hostOps[evidence.op][1] === request.method, 'unsupported');
        return answerHost(evidence, AbortSignal.any([end.signal, ctx.signal]));
      }
      requireThat(evidence?.source?.origin === origin && evidence.local?.record?.id === record.id
        && evidence.local.id === record.owner);
      requireThat(evidence.signal instanceof AbortSignal && !evidence.signal.aborted);
      const signal = AbortSignal.any([end.signal, ctx.signal]);
      const { method, headers, body } = request, { pathname, search } = new URL(request.url);
      requireThat(pathname === '/', 'invalid');
      const stream = { kind: KIND, id: record.id, name, method, headers, body, suffix: '', search, signal };
      if (!evidence.held) return receive(stream, evidence);
      // 宿主交来的 hint：拒绝也按协议的 Failure 答，由宿主原样转回 A。
      try { return await receive(stream, evidence); }
      catch (error) {
        const code = FAILURES.includes(error?.code) ? error.code : 'invalid';
        return new Response(protocol.canonical({ v: 1, profile: DISCOVERY, error: code, effects: 'none' }),
          { status: STATUS[code] ?? 409, headers: JSON_HEADERS });
      }
    };
  }
  // 提示只给按宿主所核范围列出或精确取回的深拷贝；地址发布持续到宿主结束这次交接。
  async function answerHost({ op, ...evidence }, signal) {
    if (op === 'offers') {
      requireThat(provider.source, 'unsupported');
      const { expected, blocked, a } = evidence;
      try {
        const offers = a === undefined ? provider.source.list(expected, (blocked ?? []).map(author => ({ author })))
          : [provider.source.lookup(expected, a)].filter(Boolean);
        return json({ offers: offers.map(({ hint, id, until }) => ({ hint, id, until })) });
      } catch (error) {
        if (error?.code === 'limit') return json({ limit: true });
        throw error;
      }
    }
    if (op === 'rounds') {
      let last, off;
      return new Response(new ReadableStream({
        start(controller) {
          const stop = () => {
            off?.();
            try { controller.close(); } catch { /* 已结束 */ }
          };
          // 每次整份快照分帧送：begin 一行、每对一行、end 一行，单行都在宿主的行上限内；宿主接齐 end 才整份替换。
          const send = () => {
            const { root, pairs } = facts.pairs();
            const text = [{ snapshot: 'begin', root }, ...pairs.map(pair => ({ pair })), { snapshot: 'end' }]
              .map(frame => JSON.stringify(frame) + '\n').join('');
            if (text === last || signal.aborted) return;
            last = text;
            controller.enqueue(Buffer.from(text));
          };
          off = facts.watch(send);
          send();
          if (signal.aborted) stop();
          else signal.addEventListener('abort', stop, { once: true });
        },
        cancel() { off?.(); },
      }), { headers: JSON_HEADERS });
    }
    await addressContext({ ...evidence, signal }, 'publish');
    return heldResponse(Buffer.from('{}'), signal);
  }
  function addressContext(input, purpose) {
    requireThat(!end.signal.aborted && input.gateways.length === 1 && input.gateways[0].id === record.id);
    requireThat(input.signal instanceof AbortSignal && !input.signal.aborted);
    const context = { ...input, signal: AbortSignal.any([end.signal, input.signal]) };
    if (purpose !== 'publish') return context;
    const { local: { key }, peer: { machine } } = input;
    requireThat(input.local.id === record.owner);
    // 排队期间仍只使用本次登记的 UUID。
    context.gateways = [{ ...input.gateways[0], id: record.id }];
    return createAddressPublisher(coda, facts, key, machine).publish(context);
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
    for (const name of Object.keys(records.gateway.streams)) handles.push(await coda.stream(KIND, name, handler(name)));
    record = await coda.put(ref, { spec: {}, status: {} });
    protocol.checkShape('UUID', record.id);
    let found = false;
    handles.push(await coda.watch(KIND, ({ type, id }) => {
      if (type === 'ADDED' && id === record.id) found = true;
      else end.abort();
    }, { scope: 'local' }));
    requireThat(found && !end.signal.aborted, 'conflict');
    return { dispose, source: provider.source, addressContext };
  } catch (error) {
    await dispose();
    throw error;
  }
}

let registration;
// 测试可另给证据来源与签答能力（capabilities），正式入口只用宿主的。
export async function start(coda, capabilities) {
  requireThat(!registration, 'conflict');
  registration = register(coda, friends.friendRounds(), capabilities);
  try { return await registration; }
  catch (error) { registration = undefined; throw error; }
}

export async function stop() {
  const active = await registration?.catch(() => undefined);
  if (active) {
    registration = undefined;
    await active.dispose();
  }
}

// 当前登记（没有为 undefined）。
export function current() {
  return registration;
}

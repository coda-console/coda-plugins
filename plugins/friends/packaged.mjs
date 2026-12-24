// 好友封装助手网关（discovery/2）的登记与处理器。正式入口 main.mjs 在好友功能启动后登记，登记失败不影响其余功能。
// 只能跑在 API Level 89 起的宿主上（本包要求 engines.coda 102）：宿主截获五条网关流的全部来路，发现封套由宿主原样转给持有机，不经本插件；交给本次登记的只有
// 选路的 select，以及宿主自己的两项交接（轮次快照、地址发布）。证据只认宿主说的 caller（ctx.caller.packaged），
// 不从正文、请求头或别的 caller 补证。使用封套（forward-use、incoming-use）同发现封套一样由宿主截获、原样转给持有机，
// 本插件不受理。
import { randomUUID } from 'node:crypto';
import * as protocol from '@coda-console/protocol/friend-packaged-access-v1';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import * as friends from './main.mjs';
import { createAddressPublisher } from './lib/packaged-address.mjs';
import { createPackagedReceiver, DISCOVERY, heldResponse, JSON_HEADERS, KIND, requireThat, supportsProfile } from './lib/packaged-receiver.mjs';

// 宿主自己的交接（Coda 后端 application/packaged-host.mjs）：各占 select 的一种方法。
const hostOps = { rounds: ['select', 'GET'], address: ['select', 'POST'] };

// 宿主为本次请求说的证据。
function hostEvidence(ctx) {
  const given = ctx.caller?.packaged;
  if (!given || typeof given !== 'object') return undefined;
  const { op, ...evidence } = structuredClone(given);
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

// 每次登记独占五个处理器；宿主按本次随机 key 派生记录 UUID。旧实例只能撤自己的 key。
async function register(coda, facts, { evidenceFor = (_, ctx) => hostEvidence(ctx), signSelected } = {}) {
  // 宿主可在调用处理器前完成互认，登记时就须核本进程的校验器。
  requireThat(supportsProfile(protocol, DISCOVERY), 'unsupported');
  await clearLeftovers(coda);
  const ref = { kind: KIND, key: GENERATION + randomUUID() };
  const end = new AbortController(), handles = [];
  let record;
  const receiver = createPackagedReceiver({ protocol, facts, profile: DISCOVERY, signSelected });
  function handler(name) {
    return async (request, ctx) => {
      requireThat(record && !end.signal.aborted && ctx.record?.kind === KIND && ctx.record.id === record.id);
      requireThat(name === 'select', 'unsupported');
      // 普通 ctx 没有当次宿主证据。定位、互认预检与本人证明消费由宿主截获，不能从正文或 caller 补证。
      requireThat(ctx.signal instanceof AbortSignal && !ctx.signal.aborted && typeof evidenceFor === 'function');
      const evidence = evidenceFor(request, ctx);
      if (evidence?.op) {
        requireThat(hostOps[evidence.op][0] === name && hostOps[evidence.op][1] === request.method, 'unsupported');
        return answerHost(evidence, AbortSignal.any([end.signal, ctx.signal]));
      }
      requireThat(evidence?.source?.origin === 'native-owner' && evidence.local?.record?.id === record.id
        && evidence.local.id === record.owner);
      requireThat(evidence.signal instanceof AbortSignal && !evidence.signal.aborted);
      const signal = AbortSignal.any([end.signal, ctx.signal]);
      const { method, headers, body } = request, { pathname, search } = new URL(request.url);
      requireThat(pathname === '/', 'invalid');
      return receiver({ kind: KIND, id: record.id, name, method, headers, body, suffix: '', search, signal }, evidence);
    };
  }
  // 地址发布持续到宿主结束这次交接。
  async function answerHost({ op, ...evidence }, signal) {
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
    return { dispose, addressContext };
  } catch (error) {
    await dispose();
    throw error;
  }
}

let registration;
// 测试可另给证据来源与选路签答（capabilities），正式入口只用宿主的。
export async function start(coda, capabilities) {
  requireThat(!registration, 'conflict');
  const mine = registration = register(coda, friends.friendRounds(), capabilities);
  const release = () => { if (registration === mine) registration = undefined; };
  try {
    const active = await mine;
    // 给调用方的 dispose 只撤这一份，后来的登记不动；处理器与取消信号当场中止，再删记录。
    return { ...active, dispose() { release(); return active.dispose(); } };
  } catch (error) { release(); throw error; }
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

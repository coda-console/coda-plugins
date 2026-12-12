// 写操作的请求号（requestId）账：各写入端（grants.json、红包库、会话授权的请求表）在原写入的同一次落盘里记
// `{ requestId, operation, fingerprint, outcome, createdAt }`。同号同操作同参数在保留窗口内给回原结果、不再做第二次；
// 同号不同操作或不同参数报 conflict，原记录不动；超出窗口的同号写报 request_expired，要查结果走只读的 *.lookup（不看窗口，只看记录还在不在）。
// 记录留 REQUEST_KEEP_MS，写入时顺手清掉更早的。纯逻辑，不碰 Node API，页面也加载它（窗口常量）。
// 结果（outcome）是首次写操作给调用方的完整回答，记下后不再改：同号重试与查回都给它，不按此刻的资源重新拼。
// 记录表是无原型的对象（requestTable），只按自有键取（recordIn）：constructor、__proto__ 之类的请求号与别的一样。

export const REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;
export const REQUEST_KEEP_MS = 30 * REQUEST_WINDOW_MS;
const MAX_ID = 256;

const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const refuse = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });
export const requestIdOk = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID;

// 稳定的 JSON：键排好序，undefined 的键不算，参数指纹按它比。
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(one => stable(one ?? null)).join(',')}]`;
  if (isPlain(value)) return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

/** 写入的请求号：没给 `requestId` 是 null（沿用旧行为）；给了校验，指纹取去掉 requestId 与 `ignore` 里各键之后的参数。 */
export function requestOf(operation, input = {}, ignore = []) {
  if (input?.requestId === undefined) return null;
  if (!requestIdOk(input.requestId)) throw refuse('invalid_input', `requestId 须是 1 到 ${MAX_ID} 个字符的字符串`);
  const rest = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'requestId' && !ignore.includes(key)));
  return { requestId: input.requestId, operation, fingerprint: stable(rest) };
}

// `status: 'pending'` 是先记下的意图（会话授权在签发之前记，见 session-read.mjs），还没有结果；其余的带 outcome。
export const recordOk = record => isPlain(record) && requestIdOk(record.requestId) && typeof record.operation === 'string' && record.operation !== ''
  && typeof record.fingerprint === 'string' && (record.status === 'pending' || isPlain(record.outcome)) && Number.isSafeInteger(record.createdAt) && record.createdAt >= 0;

/** 记录表：无原型对象，盘上读出来的先过它。 */
export const requestTable = (records = {}) => Object.assign(Object.create(null), records);
export const recordIn = (records, requestId) => (Object.hasOwn(records, requestId) ? records[requestId] : null);

/**
 * 同号在途合流：同一 requestId 同时到达的写复用同一个在途 Promise（指纹不同直接 conflict），只有第一个真正去做；做完（成败）就从表里拿掉。
 * 没有 requestId 的写直接做。`run` 在受理时同步登记（早于写里的第一个 await），`has(requestId, operations)` 只认操作在 `operations`（Set）里的在途写：
 * 查回据此把还没落盘的写答成 pending，共用请求号空间的别的入口在途的不算；`match`（可省）再按登记时的请求筛（如转发的目标持有机）。
 */
export function createInFlight() {
  const running = new Map();
  const run = (request, work) => {
    if (!request) return work();
    const prior = running.get(request.requestId);
    if (prior) {
      if (prior.request.operation !== request.operation || prior.request.fingerprint !== request.fingerprint)
        return Promise.reject(refuse('conflict', `请求号 ${request.requestId} 已用于另一次不同的操作，没有执行`));
      return prior.promise;
    }
    const promise = Promise.resolve().then(work).finally(() => running.delete(request.requestId));
    running.set(request.requestId, { request, promise });
    return promise;
  };
  const has = (requestId, operations, match = () => true) => {
    const request = running.get(requestId)?.request;
    return operations.has(request?.operation) && match(request);
  };
  return { run, has };
}

/** 已有记录对这次写：没有是 null；同操作同指纹、在窗口内给回记录；否则抛 conflict / request_expired。 */
export function replayOf(record, request, at) {
  if (!record || !request) return null;
  if (record.operation !== request.operation || record.fingerprint !== request.fingerprint)
    throw refuse('conflict', `请求号 ${request.requestId} 已用于另一次不同的操作，没有执行`);
  if (at - record.createdAt >= REQUEST_WINDOW_MS)
    throw refuse('request_expired', `请求号 ${request.requestId} 已超出重试窗口，请用 lookup 查回结果`);
  return record;
}

export const recordFor = (request, outcome, at) => ({ requestId: request.requestId, operation: request.operation, fingerprint: request.fingerprint, outcome, createdAt: at });

/** 按保留期清掉旧记录（就地改 `records`：requestId → 记录），返回是否清了。 */
export function pruneRecords(records, at) {
  let changed = false;
  for (const [key, record] of Object.entries(records)) if (at - record.createdAt >= REQUEST_KEEP_MS) { delete records[key]; changed = true; }
  return changed;
}

/** `*.lookup` 的入参校验与结果：命中 `{ status: 'found', operation, outcome }`，没有 `{ status: 'not-found' }`。 */
export function lookupId({ requestId } = {}) {
  if (!requestIdOk(requestId)) throw refuse('invalid_input', `requestId 须是 1 到 ${MAX_ID} 个字符的字符串`);
  return requestId;
}
/** 意图已记、结果还没落账（副作用没做完或正本还没生效）：查回给 pending，不当作查无也不当作已终结。 */
export const LOOKUP_PENDING = Object.freeze({ status: 'pending' });
export const lookupOf = record => (!record ? { status: 'not-found' } : record.status === 'pending' ? LOOKUP_PENDING
  : { status: 'found', operation: record.operation, outcome: record.outcome });

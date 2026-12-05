import { randomUUID } from 'node:crypto';
import { readFrames } from '@coda-console/protocol/frames';

const MiB = 1024 * 1024;
const MAX_ACP = 2 * MiB, MAX_MCP = 2 * MiB, SESSION_BYTES = 8 * MiB;
export const SOCKET_FRAME_BYTES = MAX_MCP + 512;
const MAX_BATCH = SOCKET_FRAME_BYTES + 512;
const REQUEST_MS = 3_000, CLOSE_MS = 1_500;
const retryCodes = new Set(['busy', 'runtime_starting', 'body_timeout', 'authorization_changed',
  'stale_generation', 'timeout', 'service_unavailable', 'peer_offline', 'interrupted',
  'ECONNRESET', 'EPIPE', 'AbortError', 'truncated']);
const accordNotFound = new Set(['没有此刻绑定着的这位好友', '好友的后端回答了 404']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const size = wire => Buffer.byteLength(wire);
const protocol = message => Object.assign(new Error(message), { code: 'invalid_input' });
const transient = error => retryCodes.has(error?.code ?? error?.name) || (error?.constructor === Error && !error.code);
const decoder = new TextDecoder('utf-8', { fatal: true });

function uuid7(now) {
  const time = now.toString(16).padStart(12, '0');
  const random = randomUUID();
  return time.slice(0, 8) + '-' + time.slice(8) + '-7' + random.slice(15);
}

function deadline(parent, ms, timers) {
  const clock = new AbortController();
  const timer = timers.setTimeout(() => clock.abort(Object.assign(new Error('好友 HTTP 请求超时'), { code: 'timeout' })), ms);
  return { signal: AbortSignal.any([parent, clock.signal]), timeout: clock.signal, clear: () => timers.clearTimeout(timer) };
}

// The signal owns the exchange, including a response that arrives after the carrier was retired.
async function fetchResponse(open, path, query, signal, body) {
  signal.throwIfAborted();
  const pending = Promise.withResolvers();
  const cancel = () => pending.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return open(path, query, signal, body);
    }).then(response => {
      if (signal.aborted) void response.body?.cancel().catch(() => {});
      else pending.resolve(response);
    }, pending.reject);
    const response = await pending.promise;
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw signal.reason;
    }
    return response;
  } finally { signal.removeEventListener('abort', cancel); }
}

async function responseJson(response, signal) {
  signal.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) throw new SyntaxError('没有 JSON 响应体');
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return JSON.parse(decoder.decode(Buffer.concat(parts, bytes)));
      bytes += value.byteLength;
      if (bytes > 8192) throw protocol('好友会话快照超过字节上限');
      parts.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function responseError(response, signal, streamId) {
  let body;
  try { body = await responseJson(response, signal); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  if (body?.streamId === streamId && response.status === 410) return terminal(body);
  const said = body?.error ?? body;
  return Object.assign(new Error(said?.message ?? `好友 HTTP ${response.status}`),
    { code: said?.code ?? (response.status >= 500 ? 'service_unavailable' : 'http_error'), status: response.status });
}

function terminal(frame) {
  if (typeof frame.reason !== 'string' || !frame.reason || !integer(frame.inSeq) ||
      (frame.cause !== undefined && typeof frame.cause !== 'string')) return protocol('无效的好友终态');
  return Object.assign(new Error(`${frame.reason}${frame.cause ? ' / ' + frame.cause : ''}（ACP 已确认 ${frame.inSeq}）`),
    { code: 'session_terminal' });
}

async function snapshot(open, path, query, signal, timers, body, ms = REQUEST_MS) {
  const limit = deadline(signal, ms, timers);
  try {
    const response = await fetchResponse(open, path, query, limit.signal, body);
    if (!response.ok) throw await responseError(response, limit.signal, query.streamId);
    try { return await responseJson(response, limit.signal); }
    catch (error) {
      if (error instanceof SyntaxError) throw Object.assign(new Error('好友会话回执不完整'), { code: 'truncated' });
      throw error;
    }
  } finally { limit.clear(); }
}

export async function probeSessionV2(open, signal, timers) {
  let caps;
  try {
    caps = await snapshot(open, '/capabilities', {}, signal, timers);
  } catch (error) {
    // Accord also uses not_found for a removed binding or an unstructured 404.
    if (!signal.aborted && error.code === 'not_found' && (error.status === undefined || error.status === 404) &&
        !accordNotFound.has(error.message)) return null;
    throw error;
  }
  if (caps?.version !== 2 || !uuid.test(caps.epoch) || !integer(caps.now) || caps.now >= 2 ** 48 ||
      !['openMs', 'graceMs', 'heartbeatMs', 'frameBytes', 'batchBytes', 'maxBatch'].every(k => integer(caps[k]) && caps[k] > 0) ||
      caps.frameBytes > SOCKET_FRAME_BYTES || caps.batchBytes > MAX_BATCH || caps.maxBatch > 64)
    throw protocol('无效的好友会话能力');
  return caps;
}

export function createBorrowerBudget() {
  const used = { input: 0, output: 0, control: 0 };
  return (pool, bytes) => {
    if (used[pool] + bytes > (pool === 'control' ? 32 : 64) * MiB)
      throw protocol('好友代理会话超过进程字节上限');
    used[pool] += bytes;
    return () => { used[pool] -= bytes; };
  };
}

export async function borrowSessionV2({ open, caps, participant, socketSignal, send, receive, ready, reserve, now, timers }) {
  const identity = { epoch: caps.epoch, streamId: uuid7(caps.now), participant };
  const life = new AbortController(), alive = AbortSignal.any([life.signal, socketSignal]);
  const input = [], calls = new Map();
  let inputBytes = 0, controlBytes = 0;
  let generation = 0, carrier, assigned = 0, submitted = 0, confirmed = 0, remoteAck = 0;
  let committed = 0, consumed = 0, seen = 0, pieces = [], partial = 0;
  let opened = false, remoteEnded = false, attemptOpen = false;
  let clock = now();
  const time = () => (clock = Math.max(clock, now()));
  const waiters = new Set();
  const wake = () => { for (const done of waiters) done(); };
  const request = (path, params, signal, body, ms) => snapshot(open, path, { ...identity, ...params }, signal, timers, body, ms);
  const invalid = () => protocol('好友会话快照或事件序号无效');
  const releaseOutput = reserve('output', caps.frameBytes + MAX_ACP + SOCKET_FRAME_BYTES);

  function wait(signal, ms) {
    signal.throwIfAborted();
    return new Promise(resolve => {
      const done = () => {
        timers.clearTimeout(timer);
        signal.removeEventListener('abort', done);
        waiters.delete(done);
        resolve();
      };
      const timer = ms === undefined ? undefined : timers.setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
      waiters.add(done);
    }).then(() => signal.throwIfAborted());
  }

  function pause(signal, ms) {
    const until = time() + ms;
    return (async () => {
      while (time() < until) await wait(signal, until - time());
    })();
  }

  function releaseCall(call) {
    if (call.release) {
      call.release();
      controlBytes -= size(call.wire);
      delete call.release;
      delete call.wire;
    }
  }

  function pruneCalls() {
    for (const [id, call] of calls) {
      // A replay retains its original outSeq. Once ACKed, seen also excludes delayed copies.
      if (call.done && call.outSeq <= remoteAck) calls.delete(id);
    }
  }

  function reconcile(frame, expected, ackLimit) {
    if (frame.streamId !== identity.streamId || frame.generation !== expected ||
        !integer(frame.inSeq) || frame.inSeq > submitted || !integer(frame.ackOutSeq) || frame.ackOutSeq > ackLimit)
      throw invalid();
    if (frame.reason !== undefined) throw terminal(frame);
    const previous = confirmed;
    confirmed = Math.max(confirmed, frame.inSeq);
    remoteAck = Math.max(remoteAck, frame.ackOutSeq);
    while (input[0]?.inSeq <= confirmed) {
      const entry = input.shift();
      inputBytes -= entry.bytes;
      entry.release();
    }
    pruneCalls();
    if (confirmed > previous) wake();
  }

  async function admit() {
    const until = time() + caps.openMs;
    let delay = 50;
    for (;;) {
      try {
        alive.throwIfAborted();
        attemptOpen = true;
        const frame = await request('/open', {}, alive, '');
        reconcile(frame, 0, 0);
        return;
      } catch (error) {
        if (!transient(error) || time() >= until) throw error;
        await pause(alive, Math.min(delay, until - time()));
        if (time() >= until) throw error;
        delay = Math.min(delay * 2, 1_000);
      }
    }
  }

  async function runtime(chunk, outSeq) {
    if (typeof chunk !== 'string' || chunk.length > 87_384) throw invalid();
    const bytes = Buffer.from(chunk, 'base64');
    if (!bytes.length || bytes.length > 64 * 1024 || bytes.toString('base64') !== chunk) throw invalid();
    let from = 0;
    for (let lf; (lf = bytes.indexOf(10, from)) !== -1; from = lf + 1) {
      const tail = bytes.subarray(from, lf);
      if (partial + tail.length >= MAX_ACP) throw protocol('出借端 ACP 帧超过字节上限');
      let frame;
      try {
        const line = decoder.decode(partial ? Buffer.concat([...pieces, tail], partial + tail.length) : tail);
        if (line.trim()) {
          frame = JSON.parse(line);
          if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw invalid();
        }
      } catch { throw protocol('出借端 runtime NDJSON 无效'); }
      pieces = [];
      partial = 0;
      if (!frame) continue;
      if (!opened) {
        if (frame.ready !== true) throw protocol(frame.error ?? '出借端 Agent 未就绪');
        await send({ ready: true });
        alive.throwIfAborted();
        opened = true;
        ready();
        wake();
      } else if (frame.ready !== true) {
        await send({ acp: frame });
        alive.throwIfAborted();
      }
    }
    if (from !== bytes.length) {
      partial += bytes.length - from;
      if (partial >= MAX_ACP) throw protocol('出借端 ACP 帧超过字节上限');
      pieces.push(bytes.subarray(from));
    }
    // Only the suffix of this event remains incomplete once a delimiter was processed.
    if (from > 0) consumed = outSeq - 1;
  }

  async function deliver(frame) {
    const { type, outSeq, callId } = frame;
    if (type === 'acp') await runtime(frame.chunk, outSeq);
    else if (type === 'mcp') {
      if (!uuid.test(callId) || !frame.request || typeof frame.request.body !== 'string' ||
          size(frame.request.body) > MiB || size(JSON.stringify(frame.request)) > MAX_MCP) throw invalid();
      if (!calls.has(callId)) {
        if (calls.size >= 1024) throw protocol('好友 MCP 回调记录过多');
        calls.set(callId, { outSeq });
        await send({ mcp: callId, request: frame.request });
      }
    } else if (type === 'mcpCancel') {
      if (!uuid.test(callId) || !['canceled', 'mcp_timeout'].includes(frame.reason)) throw invalid();
      const call = calls.get(callId);
      if (call && !call.done) {
        call.done = true;
        if (!call.wire) await send({ mcpCancel: callId });
        releaseCall(call);
      }
    } else throw invalid();
    alive.throwIfAborted();
    seen = outSeq;
    if (!partial) consumed = seen;
  }

  async function attemptEvents(current) {
    const { generation, controller } = current;
    const signal = AbortSignal.any([alive, controller.signal]);
    const limit = deadline(signal, REQUEST_MS, timers);
    let reader, timer, cancelRead, cursor = committed;
    const timeout = () => controller.abort(limit.timeout.reason);
    try {
      // Abort the carrier at the deadline, while leaving its signal live after the headers arrive.
      limit.timeout.addEventListener('abort', timeout, { once: true });
      const response = await fetchResponse(open, '/events', { ...identity, generation, ackOutSeq: cursor }, signal);
      if (!response.ok) throw await responseError(response, signal, identity.streamId);
      limit.clear();
      if (!response.body || !/^application\/x-ndjson(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        void response.body?.cancel().catch(() => {});
        throw protocol('出借端事件流格式无效');
      }
      reader = readFrames(response.body, { maxBytes: caps.frameBytes - 1 });
      cancelRead = () => { if (reader) void reader.return().catch(() => {}); };
      signal.addEventListener('abort', cancelRead, { once: true });
      signal.throwIfAborted();
      let hello = false;
      for (;;) {
        const idle = () => controller.abort(Object.assign(new Error('好友事件流读空闲超时'), { code: 'timeout' }));
        timer = timers.setTimeout(idle, hello ? Math.min(caps.heartbeatMs * 2, caps.graceMs) : REQUEST_MS);
        const { value: frame, done } = await reader.next();
        timers.clearTimeout(timer);
        if (signal.aborted) throw signal.reason;
        if (done) {
          reader = null;
          throw new Error('好友事件载体已结束');
        }
        if (!hello && frame.type !== 'hello') throw invalid();
        if (frame.type === 'terminal') {
          reconcile(frame, generation, committed);
          throw invalid();
        }
        if (frame.type === 'superseded') {
          if (frame.generation !== generation) throw invalid();
          throw Object.assign(new Error('好友事件载体已被替换'), { code: 'stale_generation' });
        }
        if (frame.type === 'hello' || frame.type === 'heartbeat') {
          if (hello === (frame.type === 'hello') || (!hello && (frame.ackOutSeq !== cursor || frame.inSeq < confirmed))) throw invalid();
          reconcile(frame, generation, committed);
          if (hello) current.progress = true;
          else {
            hello = true;
            carrier = current;
            wake();
          }
          continue;
        }
        if (!integer(frame.outSeq) || frame.outSeq > cursor + 1 || frame.outSeq === 0)
          throw protocol('好友事件序号有缺口，无法继续原会话');
        cursor = Math.max(cursor, frame.outSeq);
        if (frame.outSeq > seen) {
          await deliver(frame);
          current.progress = true;
        }
        // The lender will accept an ACK on this carrier only for positions it has offered here.
        const ack = Math.min(cursor, consumed);
        if (ack > committed) {
          committed = ack;
          wake();
        }
      }
    } finally {
      if (carrier === current) carrier = undefined;
      signal.removeEventListener('abort', cancelRead);
      limit.timeout.removeEventListener('abort', timeout);
      controller.abort();
      wake();
      limit.clear();
      timers.clearTimeout(timer);
      if (reader) await reader.return().catch(() => {});
    }
  }

  async function events() {
    let retryUntil, delay = 50;
    for (;;) {
      alive.throwIfAborted();
      const current = { generation: ++generation, controller: new AbortController() };
      try { await attemptEvents(current); }
      catch (error) {
        if (alive.aborted) throw alive.reason;
        if (!transient(error)) throw error;
        if (current.progress || retryUntil === undefined) {
          retryUntil = time() + caps.graceMs;
          delay = 50;
        }
        if (time() >= retryUntil) throw error;
        await pause(alive, Math.min(delay, retryUntil - time()));
        delay = Math.min(delay * 2, 1_000);
      }
    }
  }

  function accept(frame) {
    if (frame.mcpResult) {
      const call = calls.get(frame.mcpResult);
      if (!call || call.done || call.wire) return;
      const { result } = frame;
      const wire = JSON.stringify({ callId: frame.mcpResult, result });
      if (typeof result?.body !== 'string' || size(result.body) > MiB || size(JSON.stringify(result)) > MAX_MCP ||
          size(wire) + 64 > caps.batchBytes || controlBytes + size(wire) > SESSION_BYTES)
        throw protocol('好友 MCP 结果超过字节上限');
      call.release = reserve('control', size(wire));
      call.wire = wire;
      controlBytes += size(wire);
    } else {
      if (frame.acp?.jsonrpc !== '2.0') throw protocol('无效的 ACP 消息');
      const inSeq = ++assigned;
      const wire = JSON.stringify({ inSeq, acp: frame.acp }), bytes = size(wire);
      if (size(JSON.stringify(frame.acp)) >= MAX_ACP || bytes + 1 > caps.frameBytes || bytes + 13 > caps.batchBytes ||
          input.length >= 64 || inputBytes + bytes > SESSION_BYTES) throw protocol('好友 ACP 请求超过容量上限');
      input.push({ inSeq, wire, bytes, release: reserve('input', bytes) });
      inputBytes += bytes;
    }
    wake();
  }

  async function localInput() {
    while (!alive.aborted) {
      const { value, done } = await receive.next();
      if (done || alive.aborted) return;
      accept(value);
    }
  }

  function acpBatch() {
    const entries = [];
    let bytes = 12;
    for (const entry of input) {
      if (entries.length === caps.maxBatch || bytes + entry.bytes + 1 > caps.batchBytes) break;
      entries.push(entry.wire);
      bytes += entry.bytes + 1;
      submitted = Math.max(submitted, entry.inSeq);
    }
    return '{"frames":[' + entries.join(',') + ']}';
  }

  async function submit(lane) {
    let delay = 50;
    for (;;) {
      alive.throwIfAborted();
      const current = carrier;
      const ack = committed;
      const call = lane === 'control' ? [...calls.values()].find(call => call.wire) : undefined;
      if (!current || (lane === 'acp' ? !opened || !input.length : !call && ack <= remoteAck)) {
        await wait(alive);
        continue;
      }
      const signal = AbortSignal.any([alive, current.controller.signal]);
      const body = lane === 'acp' ? acpBatch() :
        `{"ackOutSeq":${ack}${call ? ',"mcpResult":' + call.wire : ''}}`;
      const before = confirmed;
      try {
        const frame = await request('/send', { generation: current.generation, lane }, signal, body);
        if (alive.aborted || carrier !== current) continue;
        reconcile(frame, current.generation, committed);
        if (call) {
          call.done = true;
          releaseCall(call);
          pruneCalls();
        }
        if (lane === 'control' || confirmed > before) {
          delay = 50;
          continue;
        }
      } catch (error) {
        if (alive.aborted || carrier !== current) continue;
        if (error.code === 'stale_generation') current.controller.abort(error);
        else if (!transient(error)) throw error;
      }
      await pause(alive, delay);
      delay = Math.min(delay * 2, 1_000);
    }
  }

  async function closeRemote() {
    if (!attemptOpen || remoteEnded) return;
    const cleanup = deadline(new AbortController().signal, CLOSE_MS, timers);
    const close = (generation, ms) => request('/send', { generation, lane: 'control' }, cleanup.signal, '{"close":"closed"}', ms);
    let response;
    try {
      if (generation) {
        try { await close(generation, CLOSE_MS / 3); return; }
        catch (error) { if (error.code === 'session_terminal') return; }
      }
      response = await fetchResponse(open, '/events', { ...identity, generation: ++generation, ackOutSeq: committed }, cleanup.signal);
      if (response.ok) await close(generation);
    } catch { /* The lender's detached grace bounds cleanup when it cannot be reached. */ }
    finally {
      void response?.body?.cancel().catch(() => {});
      cleanup.clear();
    }
  }

  try {
    await admit();
    await Promise.race([events(), localInput(), submit('acp'), submit('control')]);
  } catch (error) {
    remoteEnded = error.code === 'session_terminal';
    throw error;
  } finally {
    life.abort();
    wake();
    for (const entry of input.splice(0)) entry.release();
    pieces = [];
    releaseOutput();
    for (const [id, call] of calls) {
      releaseCall(call);
      if (!socketSignal.aborted && !call.done) await send({ mcpCancel: id }).catch(() => {});
    }
    calls.clear();
    await closeRemote();
  }
}

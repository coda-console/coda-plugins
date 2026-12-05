import { randomUUID } from 'node:crypto';

const MiB = 1024 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPEN_MS = 120_000, SKEW_MS = 30_000;
const GRACE_MS = 45_000, HEARTBEAT_MS = 15_000, MCP_MS = 10_000, BODY_MS = 15_000;
const ACP_BYTES = 2 * MiB, MCP_BYTES = 2 * MiB, MCP_BODY = MiB;
const FRAME_BYTES = ACP_BYTES + 512, BATCH_BYTES = FRAME_BYTES + 512;
const POOLS = {
  output: { session: 8 * MiB, process: 64 * MiB },
  input: { session: 8 * MiB, process: 64 * MiB },
  control: { session: 8 * MiB, process: 32 * MiB },
  ingress: { session: 8 * MiB, process: 32 * MiB },
  controlIngress: { session: 8 * MiB, process: 32 * MiB },
  localIngress: { session: 8 * MiB, process: 32 * MiB },
  replies: { session: 8 * MiB, process: 32 * MiB },
};
const MAX_SESSIONS = 64, MAX_RECORDS = 1024, MAX_REQUESTS = 128, MAX_BATCH = 64, MAX_MCP = 16, MAX_OUTPUT = 1024;
const bytes = value => Buffer.byteLength(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const line = value => JSON.stringify(value) + '\n';
const seq = value => Number.isSafeInteger(value) && value >= 0;
const querySeq = value => /^(0|[1-9][0-9]*)$/.test(value ?? '') ? Number(value) : NaN;
const paths = new Map([['/capabilities', 'GET'], ['/open', 'POST'], ['/events', 'GET'], ['/send', 'POST']]);

export function createSessionV2({ authorize, openRuntime, occupied, fail, now, timers }) {
  const epoch = randomUUID(), records = new Map(), live = new Map(), usage = {};
  const shutdown = new AbortController();
  let clock = -Infinity, requests = 0;
  const time = () => (clock = Math.max(clock, now()));
  const invalid = () => fail('invalid_input', '无效的好友会话参数或帧');
  const busy = () => fail('busy', '好友会话容量已满，请重试');
  const forbidden = () => fail('forbidden', '没有这份好友会话授权');

  function reserve(run, pool, size) {
    const used = usage[pool] ?? 0, local = run?.usage[pool] ?? 0;
    if (used + size > POOLS[pool].process || local + size > POOLS[pool].session) return null;
    usage[pool] = used + size;
    if (run) run.usage[pool] = local + size;
    return () => {
      usage[pool] -= size;
      if (run) run.usage[pool] -= size;
    };
  }

  // The reservation covers both the read and the use of the decoded envelope.
  async function withJson(request, signal, run, pool, limit, use) {
    const release = reserve(run, pool, limit);
    if (!release) {
      void request.body?.cancel().catch(() => {});
      throw busy();
    }
    const deadline = new AbortController();
    signal = AbortSignal.any([signal, deadline.signal]);
    const timer = timers.setTimeout(() => deadline.abort(fail('body_timeout', '好友会话请求体超时')), BODY_MS);
    timer?.unref?.();
    let reader, abort;
    try {
      signal.throwIfAborted();
      if (!request.body) throw invalid();
      reader = request.body.getReader();
      abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
      signal.addEventListener('abort', abort, { once: true });
      const buffer = Buffer.allocUnsafe(limit);
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        if (size + value.byteLength > limit) throw fail('too_large', '好友会话请求超过字节上限');
        buffer.set(value, size);
        size += value.byteLength;
      }
      let value;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))); }
      catch { throw invalid(); }
      if (!object(value)) throw invalid();
      return use(value);
    } finally {
      timers.clearTimeout(timer);
      if (reader) {
        signal.removeEventListener('abort', abort);
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      release();
    }
  }

  function snapshot(run) {
    return { streamId: run.id, generation: run.generation, inSeq: run.inSeq, ackOutSeq: run.ackOutSeq };
  }

  function finish(run, reason) {
    if (run.signal.aborted) return;
    if (run.writing && reason !== 'write_uncertain') {
      run.record.cause = reason;
      reason = 'write_uncertain';
    }
    run.record.reason = reason;
    run.record.inSeq = run.inSeq;
    run.record.retainUntil = Math.max(run.record.expires, time() + OPEN_MS);
    live.delete(run.id);
    timers.clearTimeout(run.grace);
    run.subscription?.end({ type: 'terminal', ...snapshot(run), reason, cause: run.record.cause });
    for (const entry of run.output.values()) entry.release();
    run.output.clear();
    for (const abandon of run.replies) abandon();
    for (const entry of run.input.values()) entry.release();
    run.input.clear();
    run.controller.abort(fail(reason, '好友会话已结束'));
  }

  function grace(run) {
    run.grace = timers.setTimeout(() => finish(run, 'grace_expired'), GRACE_MS);
    run.grace?.unref?.();
  }

  function emit(run, pool, value) {
    const outSeq = run.outSeq + 1;
    const wire = line({ ...value, outSeq }), size = bytes(wire);
    const count = run.outputCounts[pool] ?? 0;
    const release = size <= FRAME_BYTES && count < MAX_OUTPUT && reserve(run, pool, size);
    if (!release) {
      finish(run, size > FRAME_BYTES ? 'frame_too_large' : 'buffer_overflow');
      return;
    }
    run.outSeq = outSeq;
    run.outputCounts[pool] = count + 1;
    run.output.set(outSeq, { wire, release() { run.outputCounts[pool]--; release(); } });
    run.subscription?.wake();
  }

  async function receiveRuntime(run) {
    let reader;
    const cancel = () => { void reader.cancel(run.signal.reason).catch(() => {}); };
    try {
      const response = await openRuntime(run.target, run.params, run.signal);
      if (!response.ok || !response.body || run.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        finish(run, 'runtime_open_failed');
        return;
      }
      reader = response.body.getReader();
      run.signal.addEventListener('abort', cancel, { once: true });
      run.ready = true;
      for (;;) {
        const { done, value } = await reader.read();
        if (run.signal.aborted) return;
        if (done) {
          finish(run, 'runtime_exit');
          return;
        }
        const release = reserve(run, 'output', value.byteLength);
        if (!release) {
          finish(run, 'buffer_overflow');
          return;
        }
        try {
          for (let at = 0; at < value.byteLength && !run.signal.aborted; at += 64 * 1024) {
            emit(run, 'output', { type: 'acp', chunk: Buffer.from(value.subarray(at, at + 64 * 1024)).toString('base64') });
          }
        } finally {
          release();
        }
      }
    } catch {
      finish(run, run.ready ? 'runtime_exit' : 'runtime_open_failed');
    } finally {
      if (reader) {
        run.signal.removeEventListener('abort', cancel);
        reader.releaseLock();
      }
    }
  }

  function open(id, record, target) {
    const controller = new AbortController();
    const run = {
      id, record, target, controller, signal: controller.signal, usage: {},
      params: { grant: record.grant, participant: record.participant, connection: id },
      output: new Map(), outputCounts: {}, input: new Map(), waiting: new Map(), replies: new Set(),
      outSeq: 0, ackOutSeq: 0, offered: 0, generationOffered: 0, inSeq: 0, generation: 0,
    };
    records.set(id, record);
    live.set(id, run);
    grace(run);
    void receiveRuntime(run);
    return run;
  }

  function ack(run, position, offered) {
    if (!seq(position) || position > offered) throw fail('invalid_ack', 'ACK 超过已发送的位置');
    for (let n = run.ackOutSeq + 1; n <= position; n++) {
      run.output.get(n).release();
      run.output.delete(n);
    }
    run.ackOutSeq = Math.max(run.ackOutSeq, position);
  }

  function events(run, generation, position, signal) {
    if (generation <= run.generation) throw fail('stale_generation', '事件代际已被使用');
    ack(run, position, run.offered);
    if (position < run.ackOutSeq) throw fail('replay_lost', '所需输出已经确认');
    run.subscription?.end({ type: 'superseded', generation: run.generation });
    timers.clearTimeout(run.grace);
    run.generation = generation;
    run.generationOffered = run.ackOutSeq;
    let cursor = run.ackOutSeq, initial = true, closed = false, pending, terminal, pulse;
    let controller, canceledByReader = false;
    function wake() {
      pending?.();
    }
    function end(frame, canceled = false) {
      if (closed) return;
      closed = true;
      terminal = frame && line(frame);
      timers.clearInterval(pulse);
      signal.removeEventListener('abort', detach);
      if (run.subscription === subscription) {
        run.subscription = null;
        if (!frame && !run.signal.aborted) grace(run);
      }
      if (!pending && !canceled) controller.close();
      wake();
    }
    const detach = () => end();
    const subscription = { end, wake };
    run.subscription = subscription;
    const readable = new ReadableStream({
      start(value) { controller = value; },
      async pull() {
        if (initial) {
          initial = false;
          controller.enqueue(Buffer.from(line({ type: 'hello', ...snapshot(run) })));
          return;
        }
        let entry = run.output.get(cursor + 1);
        if (!entry && !closed) {
          await new Promise(resolve => { pending = resolve; });
          pending = null;
          entry = run.output.get(cursor + 1);
        }
        if (closed) {
          if (canceledByReader) return;
          if (terminal) controller.enqueue(Buffer.from(terminal));
          controller.close();
        } else if (entry) {
          cursor++;
          run.offered = Math.max(run.offered, cursor);
          run.generationOffered = cursor;
          controller.enqueue(Buffer.from(entry.wire));
        } else {
          controller.enqueue(Buffer.from(line({ type: 'heartbeat', ...snapshot(run) })));
        }
      },
      cancel() {
        canceledByReader = true;
        end(undefined, true);
      },
    }, { highWaterMark: 0 });
    pulse = timers.setInterval(wake, HEARTBEAT_MS);
    pulse?.unref?.();
    signal.addEventListener('abort', detach, { once: true });
    return new Response(readable, { headers: { 'content-type': 'application/x-ndjson' } });
  }

  async function write(run) {
    if (run.writing || !run.ready) return;
    const { grant, connection } = run.params;
    while (!run.signal.aborted) {
      const entry = run.input.get(run.inSeq + 1);
      if (!entry) return;
      run.writing = true;
      try {
        const response = await openRuntime(run.target, { grant, connection }, run.signal, entry.wire);
        void response.body?.cancel().catch(() => {});
        if (run.signal.aborted) return;
        if (response.status !== 204) {
          finish(run, 'runtime_non_204');
          return;
        }
        run.input.delete(++run.inSeq);
        entry.release();
      } catch {
        finish(run, 'write_uncertain');
        return;
      } finally {
        run.writing = false;
      }
    }
  }

  function acp(run, frames) {
    if (!run.ready) throw fail('runtime_starting', '本机 runtime 尚未打开');
    if (!Array.isArray(frames) || frames.length === 0 || frames.length > MAX_BATCH) throw invalid();
    const staged = new Map();
    let next = run.inSeq + run.input.size + 1, previous;
    try {
      for (const frame of frames) {
        if (!seq(frame?.inSeq) || !frame.inSeq || (previous !== undefined && frame.inSeq !== previous + 1)
          || !object(frame.acp) || frame.acp.jsonrpc !== '2.0') throw invalid();
        previous = frame.inSeq;
        const wire = line(frame.acp), size = bytes(wire), encoded = bytes(line(frame));
        if (size > ACP_BYTES || encoded > FRAME_BYTES) throw fail('too_large', 'ACP 帧超过字节上限');
        if (frame.inSeq <= run.inSeq) continue;
        if (frame.inSeq < next) {
          if (run.input.get(frame.inSeq).wire !== wire) throw fail('sequence_conflict', '序号已用于不同的 ACP 消息');
          continue;
        }
        if (frame.inSeq !== next) throw fail('sequence_gap', 'ACP 批次存在序号缺口');
        if (run.input.size + staged.size >= MAX_BATCH) throw busy();
        const release = reserve(run, 'input', encoded);
        if (!release) throw busy();
        staged.set(next++, { wire, release });
      }
    } catch (error) {
      for (const entry of staged.values()) entry.release();
      throw error;
    }
    for (const [n, entry] of staged) run.input.set(n, entry);
    void write(run);
  }

  function mcpEnvelope(value, callId) {
    if (!object(value) || !object(value.headers) || Object.values(value.headers).some(header => typeof header !== 'string')
      || typeof value.body !== 'string'
      || (callId ? !Number.isInteger(value.status) || value.status < 200 || value.status > 599
        : !['POST', 'GET', 'DELETE'].includes(value.method))) throw invalid();
    const wire = JSON.stringify(value);
    if (callId ? bytes(JSON.stringify({ mcpResult: callId, result: value })) >= MCP_BYTES
      : bytes(value.body) > MCP_BODY || bytes(wire) > MCP_BYTES) throw fail('too_large', 'MCP JSON 超过字节上限');
    return wire;
  }

  function reply(run, wire, signal) {
    const release = reserve(run, 'replies', bytes(wire));
    if (!release) throw busy();
    let controller;
    const drop = () => {
      run.replies.delete(abandon);
      signal.removeEventListener('abort', abandon);
      release();
    };
    const abandon = () => {
      drop();
      controller.error(signal.reason ?? fail('interrupted', '好友会话已结束'));
    };
    const stream = new ReadableStream({
      start(value) { controller = value; },
      pull(value) {
        value.enqueue(Buffer.from(wire));
        value.close();
        drop();
      },
      cancel: drop,
    }, { highWaterMark: 0 });
    run.replies.add(abandon);
    signal.addEventListener('abort', abandon, { once: true });
    return new Response(stream, { headers: { 'content-type': 'application/json' } });
  }

  function control(run, value) {
    const { mcpResult, ackOutSeq, close } = value;
    let wire;
    if (close !== undefined && !['closed', 'canceled'].includes(close)) throw invalid();
    if (mcpResult !== undefined) {
      if (!UUID.test(mcpResult?.callId ?? '')) throw invalid();
      wire = mcpEnvelope(mcpResult.result, mcpResult.callId);
    }
    if (ackOutSeq !== undefined) ack(run, ackOutSeq, run.generationOffered);
    if (close) finish(run, close);
    else if (wire) run.waiting.get(mcpResult.callId)?.answer(wire);
  }

  async function incoming(request, { caller, signal }) {
    const url = new URL(request.url), method = paths.get(url.pathname), params = url.searchParams;
    if (!method) throw fail('not_found', '没有这个好友会话入口');
    if (method !== request.method) throw fail('method_not_allowed', '好友会话请求方法无效');
    if (requests >= MAX_REQUESTS) throw busy();
    const machine = caller?.friend?.machine, grant = params.get('grant');
    if (!machine || !UUID.test(grant ?? '')) throw forbidden();
    const both = AbortSignal.any([signal, shutdown.signal]);
    requests++;
    try {
      both.throwIfAborted();
      const id = params.get('streamId'), participant = params.get('participant');
      if (url.pathname !== '/capabilities' && (!UUID7.test(id ?? '') || !UUID.test(participant ?? ''))) throw invalid();
      let target;
      do {
        target = await authorize(machine, grant, url.pathname === '/open', both);
        both.throwIfAborted();
      } while (!target.valid());
      if (url.pathname === '/capabilities') {
        if (target.reason) throw forbidden();
        return Response.json({ version: 2, epoch, now: time(), openMs: OPEN_MS, skewMs: SKEW_MS, graceMs: GRACE_MS,
          heartbeatMs: HEARTBEAT_MS, frameBytes: FRAME_BYTES, batchBytes: BATCH_BYTES, maxBatch: MAX_BATCH });
      }
      if (params.get('epoch') !== epoch) {
        if (target.reason) throw forbidden();
        throw fail('expired', '出借端世代已失效');
      }
      const record = records.get(id);
      if (record && (record.machine !== machine || record.grant !== grant || record.participant !== participant)) throw forbidden();
      if (target.reason && (!record || target.reason === 'forbidden')) throw forbidden();
      let run = live.get(id);
      if (target.reason && run) finish(run, target.reason);
      if (record?.reason) return Response.json({ streamId: id, reason: record.reason, cause: record.cause, inSeq: record.inSeq }, { status: 410 });
      if (target.reason) throw forbidden();

      if (url.pathname === '/open') {
        if (!run) {
          const current = time(), issued = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
          const expires = issued + OPEN_MS;
          if (expires <= current || issued > current + SKEW_MS) throw fail('expired', '首次打开凭证已失效');
          for (const [key, old] of records) if (old.retainUntil <= current) records.delete(key);
          if (live.size >= MAX_SESSIONS || records.size >= MAX_RECORDS) throw busy();
          if (occupied(id)) throw fail('conflict', '本机 connection 已在使用');
          if (!target.ref) throw fail('service_unavailable', '本机好友 runtime 不可用');
          run = open(id, { machine, grant, participant, expires }, target.ref);
        }
        return Response.json(snapshot(run));
      }
      if (!run) throw fail('not_found', '没有这个好友会话');
      const generation = querySeq(params.get('generation'));
      if (!seq(generation) || !generation) throw invalid();
      if (url.pathname === '/events') return events(run, generation, querySeq(params.get('ackOutSeq')), both);
      const lane = params.get('lane');
      if (lane !== 'acp' && lane !== 'control') throw invalid();
      if (generation !== run.generation) throw fail('stale_generation', '事件代际已被替换');
      return await withJson(request, AbortSignal.any([both, run.signal]), run,
        lane === 'acp' ? 'ingress' : 'controlIngress', BATCH_BYTES, value => {
          // Reading the body yields. Another events request may have taken over.
          if (!target.valid()) throw fail('authorization_changed', '好友授权发生变化，请重试');
          if (generation !== run.generation) throw fail('stale_generation', '事件代际已被替换');
          if (lane === 'acp') acp(run, value.frames);
          else control(run, value);
          return Response.json({ ...snapshot(run), reason: record.reason, cause: record.cause });
        });
    } finally {
      requests--;
    }
  }

  async function localMcp(id, request, { caller, signal }) {
    const run = live.get(id);
    if (!run || request.method !== 'POST' || caller.friend || caller.plugin !== run.target.plugin) throw forbidden();
    if (run.waiting.size >= MAX_MCP) throw busy();
    const callId = randomUUID(), answer = Promise.withResolvers(), both = AbortSignal.any([signal, run.signal]);
    let published = false, settled = false, timer;
    function reject(error, reason) {
      if (settled) return;
      settled = true;
      run.waiting.delete(callId);
      answer.reject(error);
      if (published && !run.signal.aborted) emit(run, 'control', { type: 'mcpCancel', callId, reason });
    }
    const abort = () => reject(both.reason, 'canceled');
    both.throwIfAborted();
    both.addEventListener('abort', abort, { once: true });
    answer.promise.catch(() => {});
    run.waiting.set(callId, {
      answer(wire) {
        if (!published || settled) return;
        const response = reply(run, wire, both);
        settled = true;
        run.waiting.delete(callId);
        answer.resolve(response);
      },
    });
    const deadline = new AbortController();
    timer = timers.setTimeout(() => {
      const error = fail('mcp_timeout', '主控 MCP 回调超时');
      deadline.abort(error);
      reject(error, 'mcp_timeout');
    }, MCP_MS);
    timer?.unref?.();
    try {
      await withJson(request, AbortSignal.any([both, deadline.signal]), run, 'localIngress', MCP_BYTES, value => {
        mcpEnvelope(value);
        published = true;
        emit(run, 'control', { type: 'mcp', callId, request: value });
      });
      return await answer.promise;
    } finally {
      timers.clearTimeout(timer);
      both.removeEventListener('abort', abort);
      run.waiting.delete(callId);
    }
  }

  return {
    incoming, localMcp, has: id => live.has(id), reserved: id => records.has(id), size: () => live.size,
    inUse: grant => [...live.values()].some(run => run.record.grant === grant),
    revoke(grant) { for (const run of live.values()) if (run.record.grant === grant) finish(run, 'revoked'); },
    accord(machine, bound) {
      for (const run of live.values()) {
        if (machine !== run.target.machine) finish(run, 'identity_changed');
        else if (!bound.has(run.record.machine)) finish(run, 'friend_removed');
      }
    },
    stop() {
      for (const run of live.values()) finish(run, 'stopped');
      shutdown.abort();
      records.clear();
    },
  };
}

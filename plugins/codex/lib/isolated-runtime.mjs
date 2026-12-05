import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { openIsolated, FRAME_BYTES, MCP_BYTES } from './isolated-session.mjs';

export const KIND = 'coda/agent-runtime@1';
const REVOCATION = 'codex/friend-runtime@1';
const BRIDGE = 'friends/agent-bridge@1';
const unlimited = { from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER };
const methods = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'notifications/cancelled']);

export async function registerIsolated(coda, { platform = process.platform, open = openIsolated } = {}) {
  if (platform !== 'darwin') {
    await coda.replace(KIND, []);
    await coda.replace(REVOCATION, []);
    return;
  }
  const native = (await coda.list('coda/agent@1', { scope: 'local' }))
    .find(entry => entry.local && entry.plugin === 'coda' && entry.spec.plugin === 'codex' && entry.spec.agent === 'codex');
  if (!native) {
    await coda.replace(KIND, []);
    return;
  }
  const { id, owner } = await coda.put({ kind: KIND, key: 'local' }, {
    spec: { agent: 'codex', title: 'Codex', platform, nativeAgent: native.id, isolated: true,
      models: [], defaultModel: '', efforts: [] },
  });
  const revocation = await coda.put({ kind: REVOCATION, key: 'local' }, { spec: {} });
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const denied = () => fail('forbidden', '隔离 Codex 调用方无权接入');
  const active = new Map(), cleaning = new Map(), revoked = new Set();
  let closed = false;

  const localFriends = caller => caller.machine === owner && caller.plugin === 'friends'
    && !caller.role && !caller.device && !caller.local && !caller.friend && !caller.delegatedFriend;
  const delegated = caller => !caller.friend && caller.plugin === 'friends' && caller.role !== 'client'
    && caller.delegatedFriend?.rootAuthor && caller.delegatedFriend.machine && caller.delegatedFriend;
  const core = caller => caller.machine && !caller.local && !caller.friend && !caller.delegatedFriend && !caller.plugin
    && (caller.machine === owner && !caller.role && !caller.device || caller.role === 'backend');
  const friendKey = peer => ['friend', peer.rootAuthor ?? null, peer.machine];
  function identity(record, caller = {}, forget = false) {
    if (closed || record.kind !== KIND || record.id !== id) throw denied();
    const peer = delegated(caller);
    if (peer) return friendKey(peer);
    if (core(caller) || forget && caller.plugin === 'coda' && core({ ...caller, plugin: undefined }))
      return ['core', caller.machine];
    if (localFriends(caller)) return ['friends', owner];
    throw denied();
  }

  async function friendGrant(peer, participant, authorizationId) {
    const bridges = await coda.list(BRIDGE, { scope: 'local' }).catch(error => {
      if (error.code !== 'not_found') throw error;
      return [];
    });
    const bridge = bridges.find(entry => entry.local && entry.plugin === 'friends' && entry.owner === owner);
    if (!bridge) return null;
    const policy = await coda.query({ kind: BRIDGE, id: bridge.id }, 'execution-grant', { target: id, participant, authorizationId });
    return policy && peer[policy.subject.kind] === policy.subject.key ? policy : null;
  }

  // Core 57 owns runtime-result, quota reservations, and signed receipts. Only an accepted prompt reaches runtime-in.
  const admission = coda.protocols.register(KIND, 'execution-grant', async ({ record, caller, principal, participant, authorizationId }) => {
    if (closed || record.kind !== KIND || record.id !== id) return null;
    const peer = delegated(caller);
    if (peer) {
      if (principal[0] !== 'friend' || principal[1] !== peer.rootAuthor) return null;
      const policy = await friendGrant(peer, participant, authorizationId);
      if (!policy || revoked.has(scope(friendKey(policy.isolation ?? peer), participant))) return null;
      const { subject, isolation, ...grant } = policy;
      return grant;
    }
    if (core(caller) && principal[0] === 'backend' && principal[1] === caller.machine
      && (authorizationId === null || authorizationId === id)) return { id, ...unlimited };
    return null;
  });

  const scope = (who, participant) => join(coda.plugin.state, 'isolated-sessions',
    createHash('sha256').update(JSON.stringify(who)).digest('hex'), participant);
  async function directoryFor(who, caller, participant) {
    const peer = delegated(caller);
    if (!peer) return scope(who, participant);
    const policy = await friendGrant(peer, participant, null);
    if (!policy) throw denied();
    return scope(friendKey(policy.isolation ?? peer), participant);
  }

  const out = await coda.stream(KIND, 'runtime-out', async (_request, ctx) => {
    const who = identity(ctx.record, ctx.caller), { participant, connection } = ctx.input;
    const directory = await directoryFor(who, ctx.caller, participant);
    ctx.signal.throwIfAborted();
    if (closed || revoked.has(directory)) throw denied();
    const key = JSON.stringify([who, connection]);
    if (cleaning.has(directory) || active.has(directory) || [...active.values()].some(run => run.key === key))
      throw fail('conflict', '隔离 Codex 已在连接或清理');
    const stop = new AbortController(), signal = AbortSignal.any([ctx.signal, stop.signal]);
    const callbacks = new Map();
    const run = { key, stop, signal, callbacks, emit, cancel, writes: Promise.resolve(), queued: 0 };
    const encoder = new TextEncoder();
    let next = 0, output, writable;
    function emit(frame) {
      signal.throwIfAborted();
      const bytes = encoder.encode(JSON.stringify(frame) + '\n');
      if (bytes.length - 1 > FRAME_BYTES || output.desiredSize <= 0) throw new Error('隔离 Codex 输出超过限制');
      output.enqueue(bytes);
    }
    function cancel(id, reason) {
      const call = callbacks.get(id);
      if (!call) return;
      callbacks.delete(id);
      call.reject(reason);
      if (!signal.aborted) emit({ mcpCancel: id });
    }
    async function forward(request, requestSignal) {
      if (Buffer.byteLength(request.body) > MCP_BYTES) return { status: 413, body: '' };
      let message;
      try { message = JSON.parse(request.body); } catch {}
      if (message?.jsonrpc !== '2.0' || !methods.has(message.method)) return { status: 400, body: '' };
      requestSignal.throwIfAborted();
      signal.throwIfAborted();
      if (message.method === 'notifications/cancelled') {
        for (const [id, call] of callbacks)
          if (call.server === request.server && call.requestId === message.params?.requestId) cancel(id, new Error('MCP 已取消'));
        return { status: 202, body: '' };
      }
      if (callbacks.size >= 16) return { status: 503, body: '' };
      const id = ++next, wait = Promise.withResolvers();
      callbacks.set(id, { ...wait, server: request.server, requestId: message.id });
      const aborted = () => {
        try { cancel(id, requestSignal.reason); } catch (error) { stop.abort(error); }
      };
      requestSignal.addEventListener('abort', aborted, { once: true });
      try {
        emit({ mcp: id, request });
        return await wait.promise;
      } finally {
        requestSignal.removeEventListener('abort', aborted);
        callbacks.delete(id);
      }
    }

    active.set(directory, run);
    const body = new ReadableStream({
      start(controller) {
        output = controller;
        emit({ ready: true });
        const timer = setInterval(() => {
          if (controller.desiredSize > 0) controller.enqueue(encoder.encode('\n'));
        }, 15_000);
        signal.addEventListener('abort', () => {
          clearInterval(timer);
          for (const [id] of callbacks) cancel(id, signal.reason);
          writable?.resolve();
        }, { once: true });
        run.native = open(coda, { directory, signal, stop, forward });
        run.done = (async () => {
          try {
            const native = await run.native;
            for await (const acp of native.output) {
              while (!signal.aborted && output.desiredSize <= 0) {
                writable = Promise.withResolvers();
                await writable.promise;
              }
              emit({ acp });
            }
          } catch {
            if (!signal.aborted && output.desiredSize > 0)
              emit({ error: { code: 'service_unavailable', message: '隔离 Codex 已结束' } });
          } finally {
            stop.abort();
            if (controller.desiredSize !== null && !run.cancelled) controller.close();
            await run.native.then(native => native.done, () => {});
            active.delete(directory);
          }
        })();
        run.done.catch(error => console.error('Codex 隔离进程清理失败', error));
      },
      pull() { writable?.resolve(); },
      cancel() { run.cancelled = true; stop.abort(); },
    }, { highWaterMark: 64 });
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } });
  });

  const inbound = await coda.stream(KIND, 'runtime-in', async (request, ctx) => {
    const key = JSON.stringify([identity(ctx.record, ctx.caller), ctx.input.connection]);
    const run = [...active.values()].find(item => item.key === key && !item.signal.aborted);
    if (!run) throw fail('not_found', '隔离 Codex 连接已断开');
    const frames = coda.frames.read(request.body, { maxBytes: FRAME_BYTES });
    try {
      const { value, done } = await frames.next();
      if (!done && !(await frames.next()).done) throw fail('invalid_input', '一次只接受一帧');
      run.signal.throwIfAborted();
      if (!done && value?.acp?.jsonrpc === '2.0' && Object.keys(value).length === 1) {
        if (run.queued >= 64) throw fail('conflict', '等待写入的 ACP 帧过多');
        run.queued++;
        run.writes = run.writes.then(async () => {
          const native = await run.native;
          run.signal.throwIfAborted();
          if (value.acp.method === 'session/cancel')
            for (const [id] of run.callbacks) run.cancel(id, new Error('ACP 已取消'));
          try { await native.send(value.acp); } catch (error) {
            if (!error.rpcCode) throw error;
            if (Object.hasOwn(value.acp, 'id'))
              run.emit({ acp: { jsonrpc: '2.0', id: value.acp.id, error: { code: error.rpcCode, message: error.message } } });
          }
        }).catch(error => run.stop.abort(error)).finally(() => run.queued--);
      } else if (!done && Number.isSafeInteger(value?.mcpResult) && Object.keys(value).length === 2
        && Number.isInteger(value.result?.status) && value.result.status >= 200 && value.result.status <= 599
        && typeof value.result.body === 'string' && Buffer.byteLength(value.result.body) <= MCP_BYTES) {
        const call = run.callbacks.get(value.mcpResult);
        run.callbacks.delete(value.mcpResult);
        call?.resolve(value.result);
      } else if (!done) throw fail('invalid_input', '隔离 Codex 帧无效');
    } catch (error) {
      if (['too_large', 'truncated', 'invalid'].includes(error.code)) throw fail('invalid_input', error.message);
      throw error;
    } finally { await frames.return(); }
    return new Response(null, { status: 204 });
  });

  async function clear(directory) {
    if (!cleaning.has(directory)) cleaning.set(directory, (async () => {
      const run = active.get(directory);
      run?.stop.abort();
      await run?.done;
      await run?.writes;
      await rm(directory, { recursive: true, force: true });
    })().finally(() => cleaning.delete(directory)));
    await cleaning.get(directory);
    return {};
  }
  const forget = await coda.handle(KIND, 'forget', async ({ participant }, ctx) =>
    clear(await directoryFor(identity(ctx.record, ctx.caller, true), ctx.caller, participant)));
  const revoke = await coda.handle(REVOCATION, 'forget-isolated', ({ runtime, participant, peer }, ctx) => {
    if (ctx.record.id !== revocation.id || runtime !== id || !localFriends(ctx.caller)) throw denied();
    const directory = scope(friendKey(peer), participant);
    revoked.add(directory);
    return clear(directory);
  });
  return async () => {
    closed = true;
    for (const run of active.values()) run.stop.abort();
    for (const handle of [out, inbound, forget, revoke, admission]) handle.dispose();
    await Promise.all([...active.values()].map(run => run.done));
  };
}

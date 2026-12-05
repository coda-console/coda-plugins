// Kept in both independently published Agent packages.
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const KIND = 'coda/agent-runtime@1';
const BRIDGE = 'friends/agent-bridge@1';
const unlimited = { from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER };
const FRAME_BYTES = 2 * 1024 * 1024, REQUEST_BYTES = 1024 * 1024;
const MCP_METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'notifications/cancelled']);

export async function registerRuntime(coda, { agent, title, open, discoverCatalog, remove = directory => rm(directory, { recursive: true, force: true }) }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const active = new Map(), cleaning = new Map();
  const friendIdentity = peer => JSON.stringify(['friend', peer.rootAuthor ?? null, peer.machine, id]);
  const native = (await coda.list('coda/agent@1', { scope: 'local' }))
    .find(entry => entry.local && entry.plugin === 'coda' && entry.spec.plugin === coda.plugin.id && entry.spec.agent === agent);
  const spec = { agent, title, platform: process.platform, isolated: true, models: [], defaultModel: '', efforts: [],
    ...(native ? { nativeAgent: native.id } : {}) };
  const resource = { kind: KIND, key: 'local' };
  const { id, owner } = await coda.put(resource, { spec });
  const catalogStop = new AbortController();
  const publishCatalog = async catalog => {
    if (!catalogStop.signal.aborted && catalog.models.length)
      await coda.put(resource, { spec: { ...spec, ...catalog } });
  };
  const catalogError = () => {
    if (!catalogStop.signal.aborted) console.error('Claude 隔离运行时暂时无法更新模型目录');
  };

  async function friendGrant(peer, participant, authorizationId, legacyMachine) {
    const bridges = await coda.list(BRIDGE, { scope: 'local' }).catch(error => {
      if (error.code === 'not_found') return [];
      throw error;
    });
    const bridge = bridges.find(entry => entry.local && entry.plugin === 'friends');
    if (!bridge) return null;
    // Only the direct legacy route lacks a participant mapping. Its selector comes from the host's authenticated peer.
    const policy = await coda.query({ kind: BRIDGE, id: bridge.id }, 'execution-grant', {
      target: id, participant, authorizationId, ...(legacyMachine ? { legacyMachine } : {}),
    });
    if (!policy) return null;
    return peer[policy.subject.kind] === policy.subject.key ? policy : null;
  }

  const admission = coda.protocols.register(KIND, 'execution-grant', ({ record, caller, principal, participant, authorizationId }) => {
    if (record.kind !== KIND || record.id !== id) return null;
    const peer = caller.delegatedFriend ?? caller.friend;
    if (peer) {
      if (principal[0] !== 'friend' || principal[1] !== (peer.rootAuthor ?? null)) return null;
      return friendGrant(peer, participant, authorizationId, caller.delegatedFriend ? undefined : peer.machine)
        .then(policy => {
          if (!policy) return null;
          const { subject, isolation, ...grant } = policy;
          return grant;
        });
    }
    if (principal[0] === 'backend' && principal[1] === caller.machine && caller.machine && !caller.plugin
      && !caller.local && caller.role !== 'client' && (authorizationId === null || authorizationId === id))
      return { id, ...unlimited };
    return null;
  });

  function identity({ record, caller }) {
    if (record.id !== id)
      throw fail('forbidden', '隔离运行时调用方无权接入');
    const peer = caller?.delegatedFriend ?? caller?.friend;
    if (peer) return friendIdentity(peer);
    if (!caller?.machine || caller.role === 'client' || caller.device && caller.role !== 'backend')
      throw fail('forbidden', '隔离运行时调用方无权接入');
    // A local Friends handler has already checked the friend and its current grant.
    if (caller.plugin === 'friends' && caller.machine === owner && !caller.role) return JSON.stringify(['friends', owner, id]);
    // Core opens streams without a plugin origin and originates forget as plugin:coda.
    if (!caller.local && (!caller.plugin || caller.plugin === 'coda' && !caller.role)) return JSON.stringify(['core', caller.machine, id]);
    throw fail('forbidden', '隔离运行时调用方无权接入');
  }

  const scope = (who, participant) => join(coda.plugin.state, 'isolated-sessions',
    createHash('sha256').update(who).digest('hex'), participant);

  const out = await coda.stream(KIND, 'runtime-out', async (_request, ctx) => {
    const who = identity(ctx), { participant, connection } = ctx.input;
    const { delegatedFriend, friend } = ctx.caller, peer = delegatedFriend ?? friend;
    const authorize = async () => {
      const current = await friendGrant(peer, participant, null, delegatedFriend ? undefined : peer.machine);
      if (!current) throw fail('forbidden', '好友没有这份 Agent 授权');
      return current;
    };
    const policy = peer && await authorize();
    const directory = scope(policy?.isolation ? friendIdentity(policy.isolation) : who, participant);
    const previous = active.get(directory);
    if (cleaning.has(directory) || previous && !previous.signal.aborted)
      throw fail('conflict', '隔离会话已连接或正在清理');
    const key = JSON.stringify([who, connection]);
    if ([...active.values()].some(run => run.key === key)) throw fail('conflict', '隔离连接号已使用');

    const stop = new AbortController(), signal = AbortSignal.any([ctx.signal, stop.signal]);
    const callbacks = new Map();
    const run = { key, stop, signal, callbacks, emit, writes: Promise.resolve(), queued: 0 };
    let next = 0, timer, output, cancelled = false, writable;
    const encode = new TextEncoder();
    function emit(frame) {
      signal.throwIfAborted();
      const bytes = encode.encode(JSON.stringify(frame) + '\n');
      if (bytes.length - 1 > FRAME_BYTES || output.desiredSize <= 0) throw new Error('隔离运行时输出超过限制');
      output.enqueue(bytes);
    }

    function cancel(id, reason) {
      const call = callbacks.get(id);
      if (!call) return;
      callbacks.delete(id);
      call.reject(reason);
      if (!signal.aborted) emit({ mcpCancel: id });
    }
    run.cancel = cancel;

    async function forward(request, requestSignal) {
      if (request.method !== 'POST') return { status: 405, headers: { allow: 'POST' }, body: '' };
      if (Buffer.byteLength(request.body) > REQUEST_BYTES) return { status: 413, headers: {}, body: '' };
      const message = JSON.parse(request.body);
      if (message?.jsonrpc !== '2.0' || !MCP_METHODS.has(message.method)) return { status: 400, headers: {}, body: '' };
      requestSignal.throwIfAborted();
      signal.throwIfAborted();
      if (message.method === 'notifications/cancelled') {
        for (const [id, call] of callbacks)
          if (call.server === request.server && call.requestId === message.params?.requestId) cancel(id, new Error('MCP 已取消'));
        return { status: 202, headers: {}, body: '' };
      }
      if (callbacks.size >= 16) return { status: 503, headers: {}, body: '' };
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
    run.native = (async () => {
      await previous?.done;
      if (delegatedFriend) await authorize();
      signal.throwIfAborted();
      return open({ directory, stop, signal, forward, ...(peer && { authorize }),
        publishCatalog: catalog => { void publishCatalog(catalog).catch(catalogError); },
        idle: () => run.queued === 0 && callbacks.size === 0 });
    })();
    const body = new ReadableStream({
      start(controller) {
        output = controller;
        const end = () => {
          clearInterval(timer);
          for (const [id] of callbacks) cancel(id, signal.reason);
          writable?.resolve();
          if (!cancelled) controller.close();
        };
        const finished = (async () => {
          try {
            emit({ ready: true });
            timer = setInterval(() => {
              if (controller.desiredSize > 0) controller.enqueue(encode.encode('\n'));
            }, 15_000);
            const native = await run.native;
            for await (const acp of native.output) {
              while (!signal.aborted && controller.desiredSize <= 0) {
                writable = Promise.withResolvers();
                await writable.promise;
              }
              emit({ acp });
              native.emitted(acp);
            }
          } catch {
            if (!signal.aborted && controller.desiredSize > 0) emit({ error: { code: 'service_unavailable', message: '隔离运行时已结束' } });
          } finally {
            stop.abort();
            await run.native.then(native => native.done, () => {});
          }
        })();
        signal.addEventListener('abort', end, { once: true });
        if (signal.aborted) end();
        run.done = finished.finally(() => { if (active.get(directory) === run) active.delete(directory); });
        run.done.catch(() => {});
      },
      pull() { writable?.resolve(); },
      cancel() { cancelled = true; stop.abort(); },
    }, { highWaterMark: 64 });
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } });
  });

  const inbound = await coda.stream(KIND, 'runtime-in', async (request, ctx) => {
    const key = JSON.stringify([identity(ctx), ctx.input.connection]);
    const run = [...active.values()].find(item => item.key === key && !item.signal.aborted);
    if (!run) throw fail('not_found', '隔离连接已断开');
    const frames = coda.frames.read(request.body, { maxBytes: FRAME_BYTES });
    try {
      const { value, done } = await frames.next();
      if (!done && !(await frames.next()).done) throw fail('invalid_input', '一次只接受一帧');
      run.signal.throwIfAborted();
      if (!done && value.acp?.jsonrpc === '2.0' && Object.keys(value).length === 1) {
        if (run.queued >= 64) throw fail('conflict', '等待写入的 ACP 帧过多');
        run.queued++;
        run.writes = run.writes.then(async () => {
          const native = await run.native;
          run.signal.throwIfAborted();
          if (value.acp.method === 'session/cancel')
            for (const [id] of run.callbacks) run.cancel(id, new Error('ACP 已取消'));
          try { await native.send(value.acp); } catch (error) {
            if (!error.rpcCode) throw error;
            run.emit({ acp: { jsonrpc: '2.0', id: value.acp.id, error: { code: error.rpcCode, message: error.message } } });
          }
        }).catch(error => run.stop.abort(error)).finally(async () => {
          run.queued--;
          if (!run.signal.aborted) (await run.native).settled();
        });
      } else if (!done && Number.isSafeInteger(value.mcpResult) && Object.keys(value).length === 2
        && Number.isInteger(value.result?.status) && value.result.status >= 200 && value.result.status <= 599
        && typeof value.result.body === 'string') {
        const call = run.callbacks.get(value.mcpResult);
        run.callbacks.delete(value.mcpResult);
        call?.resolve(value.result);
      } else if (!done) throw fail('invalid_input', '隔离运行时帧无效');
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
      await remove(directory);
    })().finally(() => cleaning.delete(directory)));
    await cleaning.get(directory);
    return {};
  }
  const forget = await coda.handle(KIND, 'forget', async ({ participant }, ctx) => {
    const who = identity(ctx), { delegatedFriend, friend } = ctx.caller, peer = delegatedFriend ?? friend;
    const policy = peer && await friendGrant(peer, participant, null, delegatedFriend ? undefined : peer.machine);
    if (peer && !policy) throw fail('forbidden', '好友没有这份 Agent 授权');
    return clear(scope(policy?.isolation ? friendIdentity(policy.isolation) : who, participant));
  });
  const revoke = await coda.handle(`${coda.plugin.id}/friend-runtime@1`, 'forget-isolated',
    ({ runtime, participant, peer }, { caller }) => {
      if (runtime !== id || caller?.machine !== owner || caller.plugin !== 'friends' || caller.friend || caller.delegatedFriend)
        throw fail('forbidden', '隔离运行时调用方无权清理');
      return clear(scope(friendIdentity(peer), participant));
    });

  const discovery = native && discoverCatalog
    ? discoverCatalog(catalogStop.signal).then(publishCatalog).catch(catalogError)
    : null;
  return () => {
    catalogStop.abort();
    for (const run of active.values()) run.stop.abort();
    out.dispose();
    inbound.dispose();
    forget.dispose();
    revoke.dispose();
    admission.dispose();
    return discovery;
  };
}

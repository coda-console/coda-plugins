import { sandboxCatalog } from './agent/lend.mjs';
import { lendIsolation } from './agent/policy.mjs';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const KIND = 'coda/agent-runtime@1';
const BRIDGE = 'friends/agent-bridge@1';
const unlimited = { from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER };
// Core also asks for the grant while a connection is active.
const CATALOG_RETRY_MS = 30_000;
const MAX_CATALOG_RETRY_MS = 10 * 60_000;
const MAX_REASON = 200;

// `offered` is told each sandbox snapshot of Core's, `probeLayer` whether a session can run in one of them. `watch(changed)`
// calls `changed` when what `discoverCatalog` read is no longer so, and returns what ends that. A `partial` result of
// `discoverCatalog`, short of models it should have, is published as any other and asked for again as one not ready is.
export async function registerRuntime(coda, { agent, title, discoverCatalog, probeLayer, watch = () => () => {}, offered = () => {}, remove = directory => rm(directory, { recursive: true, force: true }) }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const cleaning = new Map();
  const friendIdentity = peer => JSON.stringify(['friend', peer.rootAuthor ?? null, peer.machine, id]);
  const native = (await coda.list('coda/agent@1', { scope: 'local' }))
    .find(entry => entry.local && entry.plugin === 'coda' && entry.spec.plugin === coda.plugin.id && entry.spec.agent === agent);
  // A restart keeps the catalog already published until discovery refreshes it.
  const published = (await coda.list(KIND, { scope: 'local' }).catch(error => {
    if (error.code === 'not_found') return [];
    throw error;
  })).find(entry => entry.local && entry.plugin === coda.plugin.id && entry.spec.agent === agent)?.spec;
  const { models, defaultModel, efforts } = published?.models?.length ? published : { models: [], defaultModel: '', efforts: [] };
  let spec = { agent, title, platform: process.platform, isolated: true, models, defaultModel, efforts,
    ...(native ? { nativeAgent: native.id } : {}) };
  const resource = { kind: KIND, key: 'local' };
  const capabilities = {
    isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
    modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: [],
  };
  const readiness = { installed: Boolean(native), published: true,
    credentials: { state: 'error', reason: '凭据尚未核实' }, catalog: { state: 'probing' } };

  // Independent packages. API 69 understands settlementOwner, older hosts only the base spec.
  let schema = 0, lastPublished;
  async function publish(base, status = readiness) {
    const settled = { ...base, settlementOwner: 'friends' };
    const variants = [{ ...settled, capabilities, readiness: status }, settled, base];
    for (;;) {
      const spec = variants[schema];
      const snapshot = JSON.stringify(spec);
      if (snapshot === lastPublished) return;
      try {
        const record = await coda.put(resource, { spec });
        lastPublished = snapshot;
        return record;
      } catch (error) {
        if (error?.code !== 'invalid_input' || spec === base) throw error;
        schema++;
      }
    }
  }

  // SDK discovery can finish before or after Core's sandbox contribution.
  let latest = readiness, sandbox, writes = Promise.resolve();
  function update() {
    const write = () => {
      const catalog = { ...latest.catalog }, refused = sandbox && !sandbox.probing && !sandbox.supported;
      if (sandbox?.probing) catalog.state = 'probing';
      else if (sandbox?.supported) catalog.reason = [catalog.reason, 'Nocturne 就绪，借用经 Nocturne 运行'].filter(Boolean).join('。');
      else if (refused) Object.assign(catalog, { state: 'error', reason: [...sandbox.message].slice(0, MAX_REASON).join('') });
      return publish(spec, { ...latest, installed: latest.installed && !refused, catalog });
    };
    writes = writes.then(write, write);
    return writes;
  }

  let retryMs = CATALOG_RETRY_MS, lastReadiness;
  async function refresh(result, failed = false) {
    const fresh = !!result?.models?.length;
    const catalog = { state: failed ? 'error' : fresh ? 'ready' : 'empty' };
    if (!fresh && spec.models.length) catalog.reason = '沿用上次发布的模型目录';
    const credentials = { state: result?.credentials ?? 'error' };
    if (fresh) spec = { ...spec, models: result.models, defaultModel: result.defaultModel, efforts: result.efforts ?? [] };
    const status = { ...readiness, credentials, catalog };
    const snapshot = JSON.stringify(status);
    if (snapshot !== lastReadiness) retryMs = CATALOG_RETRY_MS;
    lastReadiness = snapshot;
    latest = status;
    await update();
    return credentials.state === 'ready' && catalog.state === 'ready';
  }
  const catalogStop = new AbortController();
  const { signal } = catalogStop;
  // How the machine lends (`claude.lendIsolation`) as last told. `turn` ends with it, and with it whatever a probe begun
  // before still answers.
  let id, owner, isolation, turn = new AbortController(), withdraw, drained;
  // Core probes the plugin again with its present candidates as the handler is registered.
  function offer() {
    const sandboxed = isolation === 'nocturne', live = AbortSignal.any([signal, turn.signal]);
    drained = Promise.all([drained, withdraw?.()]);
    withdraw = sandboxCatalog(coda, id, async candidates => {
      if (live.aborted) return;
      offered(candidates);
      if (!sandboxed) return;
      const layer = await probeLayer(candidates, live).catch(() => ({ message: '无法核对 Nocturne 制品' }));
      if (live.aborted) return;
      sandbox = layer;
      await update();
    });
  }
  async function follow(settings) {
    const chosen = lendIsolation(settings);
    if (chosen === isolation) return;
    isolation = chosen;
    turn.abort();
    const mine = turn = new AbortController(), sandboxed = chosen === 'nocturne';
    capabilities.isolation = sandboxed ? 'os-sandbox' : 'app-sealed';
    sandbox = sandboxed ? { probing: true } : undefined;
    // The first publication says it.
    if (!id) return;
    try { await update(); }
    finally { if (turn === mine && !signal.aborted) offer(); }
  }
  const subscription = coda.settings.onChange(settings => follow(settings).catch(() => console.error('Claude 出借隔离方式发布失败')));
  const settings = await coda.settings.get();
  // A change told meanwhile is the later one.
  if (!isolation) await follow(settings);
  ({ id, owner } = await publish(spec));
  offer();
  await update();
  let discovery, timer, nextGrantProbeAt = 0, changed = false;
  function probeCatalog(fromGrant = false) {
    if (!native || !discoverCatalog || signal.aborted || discovery) return;
    if (fromGrant && Date.now() < nextGrantProbeAt) return;
    clearTimeout(timer);
    let ready = false;
    // A failed startup still gets an immediate retry on the first grant.
    if (fromGrant) {
      retryMs = CATALOG_RETRY_MS;
      nextGrantProbeAt = Date.now() + CATALOG_RETRY_MS;
    }
    discovery = Promise.resolve().then(() => discoverCatalog(signal)).then(async result => {
      // A successful catalog ends grant-driven retries even if login is still missing.
      if (result.models.length) nextGrantProbeAt = Infinity;
      if (!signal.aborted) ready = await refresh(result, result.failed) && !result.partial;
    }, () => !signal.aborted && refresh(null, true)).finally(() => {
      discovery = null;
      // A change that came while this probe went is probed for after it.
      if (changed) { changed = false; probeCatalog(); }
      else if (!signal.aborted && schema === 0 && !ready) {
        timer = setTimeout(probeCatalog, retryMs);
        retryMs = Math.min(2 * retryMs, MAX_CATALOG_RETRY_MS);
        timer.unref?.();
      }
    });
    discovery.catch(() => console.error('Claude 隔离运行时发布失败'));
  }

  async function friendGrant(peer, participant, authorizationId, legacyMachine) {
    const bridges = await coda.list(BRIDGE, { scope: 'local' }).catch(error => {
      if (error.code === 'not_found') return [];
      throw error;
    });
    const bridge = bridges.find(entry => entry.local && entry.plugin === 'friends');
    if (!bridge) throw fail('service_unavailable', '好友桥暂不可用');
    // Only the direct legacy route lacks a participant mapping. Its selector comes from the host's authenticated peer.
    const policy = await coda.query({ kind: BRIDGE, id: bridge.id }, 'execution-grant', {
      target: id, participant, authorizationId, ...(legacyMachine ? { legacyMachine } : {}),
    }).catch(error => {
      throw error?.code === 'not_found' ? fail('service_unavailable', '好友桥暂不可用') : error;
    });
    if (!policy) return null;
    return peer[policy.subject.kind] === policy.subject.key ? policy : null;
  }

  const admission = coda.protocols.register(KIND, 'execution-grant', async ({ record, caller, principal, participant, authorizationId }) => {
    if (record.kind !== KIND || record.id !== id) return null;
    const peer = caller.delegatedFriend ?? caller.friend;
    if (peer) {
      if (principal[0] !== 'friend' || principal[1] !== (peer.rootAuthor ?? null)) return null;
      const policy = await friendGrant(peer, participant, authorizationId, caller.delegatedFriend ? undefined : peer.machine);
      if (!policy) return null;
      probeCatalog(true);
      const { subject, isolation, ...grant } = policy;
      return { ...grant, scope: friendIdentity(isolation ?? peer) };
    }
    if (principal[0] === 'backend' && principal[1] === caller.machine && caller.machine && !caller.plugin
      && !caller.local && caller.role !== 'client' && (authorizationId === null || authorizationId === id)) {
      probeCatalog(true);
      return { id, ...unlimited };
    }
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

  async function clear(who, participant) {
    const directory = scope(who, participant);
    if (!cleaning.has(directory)) cleaning.set(directory, (async () => {
      await coda.isolated.stop({ runtime: id, scope: who, participant });
      await remove(directory);
    })().finally(() => cleaning.delete(directory)));
    await cleaning.get(directory);
    return {};
  }
  const forget = await coda.handle(KIND, 'forget', async ({ participant }, ctx) => {
    const who = identity(ctx), { delegatedFriend, friend } = ctx.caller, peer = delegatedFriend ?? friend;
    const policy = peer && await friendGrant(peer, participant, null, delegatedFriend ? undefined : peer.machine);
    if (peer && !policy) throw fail('forbidden', '好友没有这份 Agent 授权');
    return clear(policy?.isolation ? friendIdentity(policy.isolation) : who, participant);
  });
  const revoke = await coda.handle(`${coda.plugin.id}/friend-runtime@1`, 'forget-isolated',
    ({ runtime, participant, peer }, { caller }) => {
      if (runtime !== id || caller?.machine !== owner || caller.plugin !== 'friends' || caller.friend || caller.delegatedFriend)
        throw fail('forbidden', '隔离运行时调用方无权清理');
      return clear(friendIdentity(peer), participant);
    });

  const unwatch = watch(() => { if (discovery) changed = true; else probeCatalog(); });
  probeCatalog();
  return () => {
    catalogStop.abort();
    subscription.dispose();
    clearTimeout(timer);
    forget.dispose();
    revoke.dispose();
    admission.dispose();
    return Promise.all([discovery, drained, withdraw(), unwatch()]);
  };
}

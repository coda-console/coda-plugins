import { sandboxCatalog } from './agent/lend.mjs';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const UNBOUND = 'unbound-grant';

const KIND = 'coda/agent-runtime@1';
const BRIDGE = 'friends/agent-bridge@1';
const unlimited = { from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER };
const CATALOG_RETRY_MS = 30_000;
const MAX_CATALOG_RETRY_MS = 10 * 60_000;

export async function registerRuntime(coda, { agent, title, discoverCatalog, recheckLogin, remove = directory => rm(directory, { recursive: true, force: true }) }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const cleaning = new Map();
  const friendIdentity = peer => JSON.stringify(['friend', peer.rootAuthor ?? null, peer.machine, id]);
  const native = (await coda.list('coda/agent@1', { scope: 'local' }))
    .find(entry => entry.local && entry.plugin === 'coda' && entry.spec.plugin === coda.plugin.id && entry.spec.agent === agent);
  const resource = { kind: KIND, key: 'local' };
  // A restart keeps the catalog already published until discovery refreshes it.
  const published = (await coda.list(KIND, { scope: 'local' }).catch(error => {
    if (error.code === 'not_found') return [];
    throw error;
  })).find(entry => entry.local && entry.plugin === coda.plugin.id && entry.spec.agent === agent)?.spec;
  const { models, defaultModel, efforts } = published?.models?.length ? published : { models: [], defaultModel: '', efforts: [] };
  let spec = { agent, title, platform: process.platform, isolated: true, models, defaultModel, efforts,
    ...(native ? { nativeAgent: native.id } : {}) };
  const capabilities = {
    isolation: 'os-sandbox', mcpReload: 'cold-reload', systemPrompt: published?.capabilities?.systemPrompt === true,
    modalities: { imageInput: published?.capabilities?.modalities?.imageInput === true, imageToolResult: true }, residualMetaTools: ['list_resources', 'manage_task', 'read_resource'],
  };
  const readiness = { installed: false, published: true,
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

  let retryMs = CATALOG_RETRY_MS, lastReadiness;
  async function refresh(result, failed = false) {
    if (result?.agentCapabilities) {
      const acp = result.agentCapabilities;
      capabilities.systemPrompt = !!acp.sessionCapabilities?.systemPrompt || acp._meta?.antigravity?.systemPrompt?.append === true;
      capabilities.modalities.imageInput = acp.promptCapabilities?.image === true;
    }
    if (result?.installed !== undefined) readiness.installed = result.installed;
    if (result?.installed === false) spec = { ...spec, models: [], defaultModel: '', efforts: [] };
    const fresh = !!result?.models?.length;
    const catalog = { state: failed ? 'error' : fresh ? 'ready' : 'empty' };
    if (result?.reason) catalog.reason = result.reason;
    else if (!fresh && spec.models.length) catalog.reason = '沿用上次发布的模型目录';
    const credentials = { state: result?.credentials ?? 'error' };
    if (result?.credentialsReason) credentials.reason = result.credentialsReason;
    if (fresh) spec = { ...spec, models: result.models, defaultModel: result.defaultModel, efforts: result.efforts ?? [] };
    const status = { ...readiness, credentials, catalog };
    const snapshot = JSON.stringify(status);
    if (snapshot !== lastReadiness) retryMs = CATALOG_RETRY_MS;
    lastReadiness = snapshot;
    await publish(spec, status);
    return credentials.state === 'ready' && catalog.state === 'ready';
  }
  const { id, owner } = await publish(spec);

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

  const admission = coda.protocols.register(KIND, 'execution-grant', ({ record, caller, principal, participant, authorizationId }) => {
    if (record.kind !== KIND || record.id !== id) return null;
    if (discoverCatalog && !readiness.installed) throw fail('service_unavailable', 'Antigravity 沙箱尚未就绪');
    const peer = caller.delegatedFriend ?? caller.friend;
    if (peer) {
      if (principal[0] !== 'friend' || principal[1] !== (peer.rootAuthor ?? null)) return null;
      const legacy = !caller.delegatedFriend;
      return friendGrant(peer, participant, authorizationId, legacy ? peer.machine : undefined)
        .then(async policy => {
          if (!policy) return null;
          const { subject, isolation, ...grant } = policy, who = friendIdentity(isolation ?? peer);
          // The direct route has no participant binding that revoking the grant would find: its session is marked, before Core
          // starts the adapter in it, never to be saved to disk.
          if (legacy && authorizationId === null) {
            const directory = scope(who, participant);
            await mkdir(directory, { recursive: true, mode: 0o700 });
            await writeFile(join(directory, UNBOUND), '');
          }
          return { ...grant, scope: who };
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

  const catalogStop = new AbortController();
  const { signal } = catalogStop;
  let previous, timer, login;
  // Only login can be refreshed outside Core's lease. Never retain the resolved paths.
  function retryLogin() {
    if (!previous || !recheckLogin || signal.aborted) return;
    timer = setTimeout(checkLogin, retryMs);
    retryMs = Math.min(2 * retryMs, MAX_CATALOG_RETRY_MS);
    timer.unref?.();
  }
  function checkLogin() {
    if (!previous || login || signal.aborted) return;
    clearTimeout(timer);
    const cached = previous;
    login = recheckLogin(signal).then(token => token ? 'ready' : 'missing', () => 'error').then(async credentials => {
      if (previous !== cached || signal.aborted) return;
      previous = { ...cached, credentials };
      if (!await refresh(previous)) retryLogin();
    }).finally(() => { login = null; });
    login.catch(() => console.error('Antigravity 隔离运行时发布失败'));
  }
  const disposeCatalog = sandboxCatalog(coda, id, async candidates => {
    if (signal.aborted) return;
    const cached = previous;
    previous = null;
    clearTimeout(timer);
    await login;
    const result = await discoverCatalog(signal, cached, candidates).catch(() =>
      ({ failed: true, installed: false, reason: '出借机 Antigravity 模型目录探测失败' }));
    if (signal.aborted) return;
    if (!result.failed && result.models.length) previous = result;
    if (!await refresh(result, result.failed)) retryLogin();
  });
  const watcher = recheckLogin && await coda.watch('coda/resource@1', ({ entry }) => {
    if (entry.plugin === coda.plugin.id) checkLogin();
  }, { scope: 'local' });
  return () => {
    watcher?.dispose();
    catalogStop.abort();
    clearTimeout(timer);
    forget.dispose();
    revoke.dispose();
    admission.dispose();
    return Promise.all([login, disposeCatalog()]);
  };
}

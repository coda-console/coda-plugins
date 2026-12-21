import { hasMcp, sandboxCatalog } from '../agent/lend.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

export const KIND = 'coda/agent-runtime@1';
const REVOCATION = 'codex/friend-runtime@1';
const BRIDGE = 'friends/agent-bridge@1';
const PROBE = fileURLToPath(new URL('../agent/catalog-probe.mjs', import.meta.url));
const unlimited = { from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER };
const CATALOG_RETRY_MS = 30_000;
const MAX_CATALOG_RETRY_MS = 10 * 60_000;

export async function discoverIsolatedCatalog(coda, signal, previous) {
  const directory = await mkdtemp(join(tmpdir(), 'coda-codex-catalog-'));
  try {
    signal.throwIfAborted();
    const args = [PROBE, directory];
    if (previous?.bundledOnly) args.push('--credentials-only');
    const child = await coda.spawn(process.execPath, args, { cwd: directory });
    const abort = () => child.kill();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.stdin.end();
    child.stderr.resume();
    try {
      const [output, { code }] = await Promise.all([text(child.stdout), child.exited]);
      signal.throwIfAborted();
      if (code !== 0) throw new Error(`目录探测进程退出（${code}）`);
      const result = JSON.parse(output);
      return result.models ? result : { ...previous, credentials: result.credentials };
    } finally {
      signal.removeEventListener('abort', abort);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function registerIsolated(coda, { platform = process.platform, discoverCatalog } = {}) {
  const native = (await coda.list('coda/agent@1', { scope: 'local' }))
    .find(entry => entry.local && entry.plugin === 'coda' && entry.spec.plugin === 'codex' && entry.spec.agent === 'codex');
  if (!native) {
    await coda.replace(KIND, []);
    return;
  }
  // A restart keeps the catalog already published.
  const published = (await coda.list(KIND, { scope: 'local' }).catch(error => {
    if (error.code === 'not_found') return [];
    throw error;
  })).find(entry => entry.local && entry.plugin === coda.plugin.id && entry.spec.agent === 'codex')?.spec;
  const { models, defaultModel, efforts } = published?.models?.length ? published : { models: [], defaultModel: '', efforts: [] };
  const resource = { kind: KIND, key: 'local' };
  let spec = { agent: 'codex', title: 'Codex', platform, nativeAgent: native.id, isolated: true, models, defaultModel, efforts };
  const capabilities = {
    isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
    modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'],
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
  let latest = readiness, blocked, writes = Promise.resolve();
  function update() {
    const write = () => {
      const catalog = { ...latest.catalog };
      if (blocked) Object.assign(catalog, { state: 'error', reason: blocked });
      return publish(spec, { ...latest, installed: latest.installed && !blocked, catalog });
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
  const { id, owner } = await publish(spec);
  const disposeCatalog = sandboxCatalog(coda, id, async candidates => {
    blocked = hasMcp(candidates) ? null : '内置 MCP 沙箱不可用';
    await update();
  });
  const revocation = await coda.put({ kind: REVOCATION, key: 'local' }, { spec: {} });
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const denied = () => fail('forbidden', '隔离 Codex 调用方无权接入');
  const cleaning = new Map(), revoked = new Set();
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
    if (!bridge) throw fail('service_unavailable', '好友桥暂不可用');
    const policy = await coda.query({ kind: BRIDGE, id: bridge.id }, 'execution-grant', { target: id, participant, authorizationId }).catch(error => {
      throw error?.code === 'not_found' ? fail('service_unavailable', '好友桥暂不可用') : error;
    });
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
      return { ...grant, scope: JSON.stringify(friendKey(isolation ?? peer)) };
    }
    if (core(caller) && principal[0] === 'backend' && principal[1] === caller.machine
      && (authorizationId === null || authorizationId === id)) return { id, ...unlimited, scope: JSON.stringify(['core', caller.machine]) };
    return null;
  });

  const scope = (who, participant) => join(coda.plugin.state, 'isolated-sessions',
    createHash('sha256').update(JSON.stringify(who)).digest('hex'), participant);
  async function scopeFor(who, caller, participant) {
    const peer = delegated(caller);
    if (!peer) return who;
    const policy = await friendGrant(peer, participant, null);
    if (!policy) throw denied();
    return friendKey(policy.isolation ?? peer);
  }

  async function clear(who, participant) {
    const directory = scope(who, participant);
    if (!cleaning.has(directory)) cleaning.set(directory, (async () => {
      await coda.isolated.stop({ runtime: id, scope: JSON.stringify(who), participant });
      await rm(directory, { recursive: true, force: true });
    })().finally(() => cleaning.delete(directory)));
    await cleaning.get(directory);
    return {};
  }
  const forget = await coda.handle(KIND, 'forget', async ({ participant }, ctx) =>
    clear(await scopeFor(identity(ctx.record, ctx.caller, true), ctx.caller, participant), participant));
  const revoke = await coda.handle(REVOCATION, 'forget-isolated', ({ runtime, participant, peer }, ctx) => {
    if (ctx.record.id !== revocation.id || runtime !== id || !localFriends(ctx.caller)) throw denied();
    const directory = scope(friendKey(peer), participant);
    revoked.add(directory);
    return clear(friendKey(peer), participant);
  });
  const catalogStop = new AbortController();
  const { signal } = catalogStop;
  let discovery, timer, previous, pending = false;
  function changed() {
    if (signal.aborted || schema !== 0) return;
    retryMs = CATALOG_RETRY_MS;
    if (discovery) pending = true;
    else probeCatalog();
  }
  function probeCatalog() {
    if (!discoverCatalog || signal.aborted || discovery) return;
    clearTimeout(timer);
    let ready = false;
    discovery = Promise.resolve().then(() => discoverCatalog(signal, previous)).then(
      async result => {
        if (signal.aborted) return;
        ready = await refresh(result, result.failed);
        previous = !result.failed && result.models.length ? result : null;
      },
      error => {
        if (signal.aborted) return;
        previous = null;
        console.error(`Codex 借用模型目录探测失败：${error.message}`);
        return refresh(null, true);
      },
    ).finally(() => {
      discovery = null;
      if (signal.aborted || schema !== 0) return;
      if (pending) {
        pending = false;
        probeCatalog();
      } else if (!ready) {
        timer = setTimeout(probeCatalog, retryMs);
        retryMs = Math.min(2 * retryMs, MAX_CATALOG_RETRY_MS);
        timer.unref?.();
      }
    });
    discovery.catch(() => console.error('Codex 隔离运行时发布失败'));
  }
  // A resource change is a hint to recheck the login, including after polling has stopped.
  const watcher = discoverCatalog && schema === 0 ? await coda.watch('coda/resource@1', ({ entry, type }) => {
    if (type === 'ADDED' && previous === undefined) return; // Initial snapshot.
    if (entry.plugin === coda.plugin.id) changed();
  }, { scope: 'local' }) : null;
  probeCatalog();
  async function stop() {
    closed = true;
    watcher?.dispose();
    catalogStop.abort();
    clearTimeout(timer);
    for (const handle of [forget, revoke, admission]) handle.dispose();
    await Promise.all([discovery, disposeCatalog()]);
  }
  return Object.assign(stop, { refresh: changed });
}

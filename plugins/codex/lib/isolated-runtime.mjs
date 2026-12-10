import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

export const KIND = 'coda/agent-runtime@1';
const REVOCATION = 'codex/friend-runtime@1';
const BRIDGE = 'friends/agent-bridge@1';
const unlimited = { from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER };

export async function registerIsolated(coda, { platform = process.platform } = {}) {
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
  // A restart keeps the catalog already published.
  const published = (await coda.list(KIND, { scope: 'local' }).catch(error => {
    if (error.code === 'not_found') return [];
    throw error;
  })).find(entry => entry.local && entry.plugin === coda.plugin.id && entry.spec.agent === 'codex')?.spec;
  const { models, defaultModel, efforts } = published?.models?.length ? published : { models: [], defaultModel: '', efforts: [] };
  const resource = { kind: KIND, key: 'local' };
  const spec = { agent: 'codex', title: 'Codex', platform, nativeAgent: native.id, isolated: true, models, defaultModel, efforts };
  // settlementOwner：红包授权每轮的结算归好友插件；执行授权的其余字段原样交给 Core。
  // Level 69 前的宿主 schema 不认这个字段，整条拒收，退回不带它发布，普通借用照常。
  const { id, owner } = await coda.put(resource, { spec: { ...spec, settlementOwner: 'friends' } }).catch(error => {
    if (error?.code !== 'invalid_input') throw error;
    return coda.put(resource, { spec });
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
  return async () => {
    closed = true;
    for (const handle of [forget, revoke, admission]) handle.dispose();
  };
}

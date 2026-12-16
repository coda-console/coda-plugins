// A friend's grant revoked through Friends (agents.revoke, lib/agent-lending.mjs) takes the lent session's idle snapshot and its
// key with it: Friends finds the session by its participant binding and asks this machine's Antigravity runtime
// (friend-runtime.mjs, as activated) to forget it (`forget-isolated`), which removes the directory Core ran the session in.
// Friends and Antigravity each run in a test host; Friends' calls of the Antigravity runtime reach it as a local Friends caller.
// Accord is a stand-in (this machine bound to ROOT, the friend F1 certified, its machine F1M).
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { activate, deactivate } from '../../../plugins/antigravity/friend-runtime.mjs';
import { AGENT, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

const read = path => readFile(new URL(path, import.meta.url), 'utf8').then(JSON.parse);
const friends = await read('../../../plugins/friends/package.json'), antigravity = await read('../../../plugins/antigravity/package.json');
const ACCORD = 'coda/accord@1', LENT = 'antigravity/friend-runtime@1';
const key = c => `ed25519:${c.repeat(64)}`;
const ROOT = key('a'), MK = key('c'), F1 = key('1'), F1M = key('4');
const AGY = '00000000-0000-4000-8000-010000000004';

test('revoking a grant through Friends removes the lent session\'s directory, its snapshot and key with it', {
  skip: !['darwin', 'linux'].includes(process.platform) && '只在出借端支持的系统上运行' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-revoke-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lentState = join(dir, 'antigravity'), friendsState = join(dir, 'friends');
  await Promise.all([mkdir(lentState), mkdir(friendsState)]);

  // The lending machine's Antigravity plugin, its Layer not configured (no catalog probe runs); Core's stop of a session is recorded.
  const agent = { kind: AGENT, id: AGY, owner: TEST_OWNER, plugin: 'coda',
    spec: { agent: 'antigravity', title: 'Antigravity', plugin: 'antigravity', models: [], defaultModel: '' } };
  const lent = createMockCoda({ plugin: { id: 'antigravity', state: lentState, protocols: antigravity.contributes.protocols }, records: [agent] });
  const stopped = [];
  lent.coda.isolated = { stop: async input => { stopped.push(input); } };
  await activate(lent.coda, { layerReady: async () => ({ ok: false, reason: '测试不配 Layer' }) });
  t.after(async () => { await deactivate(); await lent.close(); });
  const [runtime] = await lent.coda.list(RUNTIME, { scope: 'local' });

  // Friends on the same machine: its runtime lookups and calls of the Antigravity runtime go to that plugin.
  const host = createMockCoda({ plugin: { id: 'friends', state: friendsState, protocols: friends.contributes.protocols }, records: [agent] });
  t.after(() => host.close());
  const accord = { kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: ROOT },
    status: { certificate: { key: MK, root: ROOT, active: true }, friends: [{ node: 'n1', scope: 'tailnet/x', author: F1, bound: true, machine: F1M, certified: true }] } };
  const coda = { ...host.coda,
    get: async ref => ref.kind === ACCORD ? structuredClone(accord) : ref.kind === RUNTIME ? lent.coda.get(ref) : host.coda.get(ref),
    list: async (kind, options) => kind === RUNTIME || kind === LENT ? lent.coda.list(kind, options) : host.coda.list(kind, options),
    query: async (ref, operation, input) => ref.kind === ACCORD && operation === 'records' ? { records: [], truncated: false } : host.coda.query(ref, operation, input),
    call: async (ref, operation, input) => {
      if (ref.kind === LENT) return lent.call(ref, operation, input, { caller: { machine: TEST_OWNER, plugin: 'friends' } });
      // The bridge entry, published as Accord does.
      assert.deepEqual([ref.kind, operation], [ACCORD, 'publish']);
      return { author: MK, kind: input.kind, id: input.id, version: 1, audience: input.audience };
    },
  };
  const store = createRpcStore(friendsState), errors = [];
  const lending = createLending(coda, { store, runtimeGateway: () => runtime.id, platform: process.platform, onError: error => errors.push(error),
    signRpc: async () => {}, retractRpc: async () => {}, timers: { setInterval: () => 1, clearInterval: () => {} } });
  t.after(() => lending.stop());
  await lending.start();

  // F1 is granted Antigravity, and a session of its machine runs under it (the participant bound as the gateway binds it on the
  // first connection); idle, it was saved to disk in the directory Core gives it.
  const { grant } = await lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY });
  const participant = randomUUID();
  assert.equal(await store.checkAgentParticipant({ grant, target: runtime.id, participant,
    caller: { delegatedFriend: { machine: F1M, rootAuthor: F1 } }, create: true }), true);
  const scope = JSON.stringify(['friend', F1, F1M, runtime.id]);
  const directory = join(lentState, 'isolated-sessions', createHash('sha256').update(scope).digest('hex'), participant);
  const snapshots = join(directory, 'snapshots');
  await mkdir(snapshots, { recursive: true, mode: 0o700 });
  await writeFile(join(snapshots, 'key'), randomBytes(32), { mode: 0o600 });
  await writeFile(join(snapshots, 'saved.json'), JSON.stringify({ session: 's', snapshot: 'one.snap', generation: 1, initialize: {} }), { mode: 0o600 });
  await writeFile(join(snapshots, 'one.snap'), randomBytes(64), { mode: 0o600 });

  await lending.self['agents.revoke']({ grant });
  for (const deadline = Date.now() + 5000; existsSync(directory); await delay(10)) assert.ok(Date.now() < deadline, '撤权 5 秒内没有清掉会话目录');
  assert.ok(!existsSync(join(snapshots, 'key')) && !existsSync(join(snapshots, 'one.snap')));
  assert.deepEqual(stopped, [{ runtime: runtime.id, scope, participant }]);
  assert.deepEqual(errors, []);
});

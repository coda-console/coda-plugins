// 好友模块：策略的 `coda self` 处理函数、社交网关与签名网关调用方的登记，以及好友页「共享」一节的视图消息。activate 里 Accord 只读本机记录、监听变化，不查询、不发布。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/friends/main.mjs';

async function host(t, state, listed = []) {
  const dir = state === undefined ? await mkdtemp(join(tmpdir(), 'friends-main-')) : state;
  if (state === undefined) t.after(() => rm(dir, { recursive: true, force: true }));
  const self = new Map(), views = new Map(), operations = [], streams = [], served = [], disposed = [];
  const never = name => () => { throw new Error(`activate must not call coda.${name}`); };
  const coda = { plugin: { id: 'friends', path: '/x', state: dir }, query: never('query'), call: never('call'),
    get: async () => null, list: async (kind, filter) => { listed.push([kind, filter]); return []; }, put: async () => ({}), watch: async () => ({ dispose: () => disposed.push('watch') }),
    handle: (kind, operation) => { operations.push(`${kind}/${operation}`); return { dispose: () => disposed.push(`${kind}/${operation}`) }; },
    protocols: { register(kind, key) { return coda.handle(kind, key); } },
    stream: async (kind, name) => { streams.push(`${kind}/${name}`); return { dispose: () => disposed.push(`stream ${kind}/${name}`) }; },
    serve: async name => { served.push(`service ${name}`); return { dispose: () => disposed.push(`service ${name}`) }; },
    serveTunnel: async ({ endpoints }) => { served.push(`tunnel ${Object.keys(endpoints)}`); return { dispose: () => disposed.push(`tunnel ${Object.keys(endpoints)}`) }; },
    self: { handle: (name, fn) => { self.set(name, fn); return { dispose: () => disposed.push(name) }; } },
    views: { register: (id, provider) => { views.set(id, provider); return { dispose() {} }; } } };
  const open = () => {
    const page = { got: [], tell: null };
    views.get('friends').open({ postMessage: m => { page.got.push(m); return true; }, onMessage: fn => { page.tell = fn; }, onClose() {} });
    return page;
  };
  return { coda, dir, self, views, operations, streams, served, disposed, open };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 30));
// 等到页面收到这条消息的回复（最多 5 秒）：有的回复要读磁盘，机器忙时比固定的几十毫秒慢，回复的先后就会乱。
const replied = async (page, rid) => { for (const end = performance.now() + 5000; !page.got.some(m => m.rid === rid) && performance.now() < end;) await new Promise(resolve => setTimeout(resolve, 2)); };

test('activate registers the policy and sharing handlers, the gateway operations, the caller\'s proxy protocol, the agent bridge, the agent gateway and the view, with no notes or social streams, and without querying or publishing', async t => {
  const h = await host(t);
  t.after(deactivate);
  await activate(h.coda);
  await settled();
  assert.deepEqual([...h.self.keys()].sort(), ['agents.edit', 'agents.grant', 'agents.list', 'agents.lookup', 'agents.revoke', 'agents.targets', 'borrowed.list', 'borrowed.refresh', 'grants.grant', 'grants.list', 'grants.lookup', 'grants.restrict', 'grants.revoke', 'grants.targets', 'ledger.list', 'models.targets',
    'packets.claim', 'packets.estimate', 'packets.issue', 'packets.list', 'packets.lookup', 'packets.preview', 'packets.revoke', 'packets.sources', 'packets.unresolved', 'packets.writeOff', 'policy.get', 'policy.setKind', 'proxies.list', 'sessions.announce', 'sessions.grant', 'sessions.list', 'sessions.lookup', 'sessions.revoke', 'sessions.targets', 'sessions.unannounce']);
  // 转借：中转运行时的 execution-grant、transit-route 与 forget。
  assert.deepEqual(h.operations.sort(), ['coda/agent-runtime-gateway@1/catalog', 'coda/agent-runtime-gateway@1/route',
    ...['execution-grant', 'forget', 'transit-route'].map(name => `coda/agent-runtime@1/${name}`),
    ...['execution-grant', 'list-grants', 'lookup-request', 'bound-root', 'grant', 'edit-grant', 'revoke-grant', 'bind-participant'].map(name => `friends/agent-bridge@1/${name}`),
    ...['friends', 'outbox', 'publish', 'records', 'retract'].map(name => `friends/social@1/${name}`), 'remote-exec/machine@1/exec',
    ...['scan', 'fetch', 'push', 'legacy-candidates'].map(name => `friends/graph-sync@1/${name}`)].sort());
  // 好友事实同步：原生客户端的具名服务与直连好友的隧道端点。
  assert.deepEqual(h.served, ['service graph-sync', 'tunnel graph-sync']);
  // 调用方转发 exec。好友桥保留出借流，隔离运行时网关只登记选路。
  const six = kind => ['acp-in', 'acp-out', 'attachment-in', 'file-out', 'project-in', 'project-out'].map(name => `${kind}/${name}`);
  assert.deepEqual(h.streams.sort(), [...six('friends/agent-bridge@1'), 'friends/agent-bridge@1/runtime-in', 'friends/agent-bridge@1/runtime-out', 'friends/agent-bridge@1/mcp-local',
    'friends/agent-bridge@1/session-v2', 'friends/agent-bridge@1/quota-summary', 'friends/agent-bridge@1/packet-claim', 'friends/agent-bridge@1/packet-budget',
    'friends/session-share@1/read', 'friends/session-share@1/share', 'remote-exec/machine@1/pull', 'remote-exec/machine@1/push',
    // 封装助手网关最后登记六条流（这里的替身宿主不给记录 UUID，登记随即收回）。
    ...['select', 'forward-discovery', 'forward-use', 'hint', 'incoming-discovery', 'incoming-use'].map(name => `friends/packaged-access@1/${name}`)].sort());
  assert.deepEqual([...h.views.keys()], ['friends']);
});

test('已绑定个人根时激活会话分享和 Agent 网关', async t => {
  const { coda, streams, operations } = await host(t);
  t.after(deactivate);
  const root = 'ed25519:' + '1'.repeat(64);
  coda.error = (code, message, options) => Object.assign(new Error(message), { code, ...options });
  coda.watch = async (kind, notify) => {
    if (kind === 'coda/accord@1') notify({ type: 'ADDED', entry: { spec: { author: root }, status: { certificate: { root } } } });
  };
  const stream = t.mock.method(coda, 'stream');
  await activate(coda);
  const share = stream.mock.calls.find(({ arguments: [kind, name] }) => kind === 'friends/session-share@1' && name === 'share').arguments[2];
  const request = new Request('http://local/status?share=s&holder=h&kind=coda/thread@1&session=t');
  coda.openStream = async (_, name) => new Response(name);
  const response = await share(request, { caller: { friend: { rootAuthor: 'ed25519:' + '2'.repeat(64) } } });
  assert.equal(await response.text(), 'friend-read');
  assert.ok(streams.includes('friends/session-share@1/read'));
  assert.ok(operations.includes('coda/agent-runtime-gateway@1/route'));
});

test('activation clears the retired Claude mirror cache and preserves other plugin state', async t => {
  const h = await host(t);
  t.after(deactivate);
  const cache = join(h.dir, 'workspace-relay-v1');
  await mkdir(cache);
  await writeFile(join(cache, 'old-copy'), 'test fixture');
  await writeFile(join(h.dir, 'keep'), 'unrelated state');
  await activate(h.coda);
  await assert.rejects(readFile(join(cache, 'old-copy')), { code: 'ENOENT' });
  assert.equal(await readFile(join(h.dir, 'keep'), 'utf8'), 'unrelated state');
});

test('policy is read and written through `coda self` and kept in the state directory', async t => {
  const h = await host(t);
  t.after(deactivate);
  await activate(h.coda);
  assert.deepEqual(await h.self.get('policy.get')({}), { pausedKinds: [] });
  assert.deepEqual(await h.self.get('policy.setKind')({ kind: 'x', paused: true }), { pausedKinds: ['x'] });
  assert.deepEqual(await h.self.get('policy.get')({}), { pausedKinds: ['x'] });
  await assert.rejects(Promise.resolve().then(() => h.self.get('policy.setKind')({ kind: 'x', paused: 'yes' })), /paused/);
  await assert.rejects(Promise.resolve().then(() => h.self.get('policy.setKind')({ kind: 'friends/card', paused: true })), error => error.code === 'invalid_input');
  assert.deepEqual(JSON.parse(await readFile(join(h.dir, 'policy.json'), 'utf8')).pausedKinds, ['x']);
});

test('a page reads the sharing state by messages too: grants, ledger, the proxies friends granted, and the remote-exec records it can grant, this machine\'s first, then the space\'s, no proxies', async t => {
  const h = await host(t);
  t.after(deactivate);
  const rows = [{ id: 'rx-1', local: true, plugin: 'remote-exec', spec: { name: '书房的 Mac mini', os: 'macOS 15.2', user: 'leavan' }, status: { available: true } },
    { id: 'rx-2', local: true, plugin: 'remote-exec', spec: { name: '关着的' }, status: { available: false } },
    { id: 'px-1', local: true, plugin: 'friends', spec: { name: '代理记录' }, status: { available: true } },
    { id: 'rx-3', local: false, plugin: 'remote-exec', spec: { name: '别的电脑' }, status: { available: true } },
    { id: 'px-2', local: false, plugin: 'friends', spec: { name: '别的电脑上的代理记录' }, status: { available: true } },
    { id: 'ot-1', local: false, plugin: 'other', spec: { name: '别的插件的' }, status: { available: true } }];
  h.coda.error = (code, message, options) => Object.assign(new Error(message), { code, ...options });
  h.coda.list = async (kind, filter) => { if (kind === 'friends/agent-bridge@1') return []; assert.equal(kind, 'remote-exec/machine@1'); return filter?.scope === 'local' ? rows.filter(row => row.local) : rows; };
  await activate(h.coda);
  const page = h.open();
  for (const [rid, type, more] of [['a', 'grants.list'], ['b', 'ledger.list', { friend: `ed25519:${'1'.repeat(64)}`, limit: 20 }], ['c', 'proxies.list', { friend: `ed25519:${'1'.repeat(64)}` }], ['d', 'grants.targets'], ['e', 'grants.revoke', { grant: 'nope' }]]) {
    page.tell({ type, rid, ...more });
    await replied(page, rid);
  }
  assert.deepEqual(page.got.map(m => [m.rid, m.ok]), [['a', true], ['b', true], ['c', true], ['d', true], ['e', false]]);
  assert.deepEqual(page.got[0].value, { certState: 'no_identity', admitting: true, corrupt: null, grants: [], idempotentRequests: true });
  assert.deepEqual(page.got[1].value, []);
  assert.deepEqual(page.got[2].value, []);
  assert.deepEqual(page.got[3].value, [{ id: 'rx-1', name: '书房的 Mac mini', os: 'macOS 15.2', user: 'leavan', available: true, local: true, owner: null, restrictHint: false, idempotentRequests: true },
    { id: 'rx-2', name: '关着的', os: '', user: '', available: false, local: true, owner: null, restrictHint: false, idempotentRequests: true },
    { id: 'rx-3', name: '别的电脑', os: '', user: '', available: true, local: false, owner: null, restrictHint: false, idempotentRequests: true }]);
  // 系统以 Darwin 开头才提示能选「仅限目录」（只是提示，权威是授予时的探测）。
  rows.push({ id: 'rx-4', local: true, plugin: 'remote-exec', spec: { name: '笔记本', os: 'Darwin 25.1.0', user: 'me' }, status: { available: true } });
  page.tell({ type: 'grants.targets', rid: 'z' });
  await replied(page, 'z');
  assert.deepEqual(page.got.at(-1).value.map(row => [row.id, row.restrictHint]), [['rx-1', false], ['rx-2', false], ['rx-3', false], ['rx-4', true]]);
  page.got.pop();
  assert.match(page.got[4].error, /没有授权/);
  assert.equal(page.got[4].effects, 'none', 'a refusal says nothing was written');
  // 已下线的备注与别的类型、没带 id 的消息不答。
  for (const message of [{ type: 'notes.list', rid: 'f' }, { type: 'notes.set', rid: 'g', node: 'n1', note: 'x' }, { type: 'other', rid: 'h' }, { type: 'grants.list' }, null]) page.tell(message);
  await settled();
  assert.equal(page.got.length, 5, 'unknown or id-less messages are ignored');
});

test('a refusal the entrance gives before it reaches the holder (no bridge to it) reaches the page as routed: false; other refusals carry no such mark', async t => {
  const h = await host(t);
  t.after(deactivate);
  h.coda.error = (code, message, options) => Object.assign(new Error(message), { code, ...options });
  await activate(h.coda);
  const page = h.open();
  page.tell({ type: 'agents.grant', rid: 'g', subject: { kind: 'rootAuthor', key: `ed25519:${'1'.repeat(64)}` }, agent: '00000000-0000-4000-8000-010000000002', holder: 'other-machine', requestId: 'req-1' });
  await replied(page, 'g');
  page.tell({ type: 'grants.revoke', rid: 'r', grant: 'nope' });
  await replied(page, 'r');
  const reply = rid => page.got.find(m => m.rid === rid);
  assert.deepEqual([reply('g').ok, reply('g').code, reply('g').effects, reply('g').routed], [false, 'not_found', 'none', false]);
  assert.deepEqual([reply('r').ok, reply('r').effects, 'routed' in reply('r')], [false, 'none', false]);
});

test('a page can look up a write by requestId on every writing end: read-only, and an id nobody recorded is not-found', async t => {
  const h = await host(t);
  t.after(deactivate);
  await activate(h.coda);
  const page = h.open();
  const kinds = ['grants.lookup', 'agents.lookup', 'sessions.lookup', 'packets.lookup'];
  for (const [i, type] of kinds.entries()) {
    page.tell({ type, rid: `l${i}`, requestId: 'never-written' });
    await replied(page, `l${i}`);
  }
  assert.deepEqual(page.got.map(m => [m.rid, m.ok, m.value]), kinds.map((_, i) => [`l${i}`, true, { status: 'not-found' }]));
  page.tell({ type: 'grants.lookup', rid: 'bad' });
  await replied(page, 'bad');
  assert.deepEqual([page.got.at(-1).ok, page.got.at(-1).code, page.got.at(-1).effects], [false, 'invalid_input', 'none']);
});

test('without a state directory policy and sharing fail plainly, and deactivate disposes what activate registered', async t => {
  const h = await host(t, null);
  await activate(h.coda);
  await assert.rejects(Promise.resolve().then(() => h.self.get('policy.get')({})), /状态目录/);
  await assert.rejects(Promise.resolve().then(() => h.self.get('grants.list')({})), /状态目录/);
  await settled();
  deactivate();
  // 借用端的网关不要状态目录，照样登记、照样撤掉。
  assert.deepEqual(h.disposed.sort(), ['agents.edit', 'agents.grant', 'agents.list', 'agents.lookup', 'agents.revoke', 'agents.targets', 'borrowed.list', 'borrowed.refresh', 'coda/agent-runtime-gateway@1/catalog', 'coda/agent-runtime-gateway@1/route',
    ...['fetch', 'legacy-candidates', 'push', 'scan'].map(name => `friends/graph-sync@1/${name}`), 'friends/social@1/friends', 'friends/social@1/outbox', 'friends/social@1/publish', 'friends/social@1/records', 'friends/social@1/retract',
    'grants.grant', 'grants.list', 'grants.lookup', 'grants.restrict', 'grants.revoke', 'grants.targets', 'ledger.list', 'models.targets',
    'packets.claim', 'packets.estimate', 'packets.issue', 'packets.list', 'packets.lookup', 'packets.preview', 'packets.revoke', 'packets.sources', 'packets.unresolved', 'packets.writeOff',
    'policy.get', 'policy.setKind', 'proxies.list', 'service graph-sync', 'sessions.announce', 'sessions.grant', 'sessions.list', 'sessions.lookup', 'sessions.revoke', 'sessions.targets', 'sessions.unannounce',
    'stream friends/session-share@1/read', 'stream friends/session-share@1/share', 'tunnel graph-sync', 'watch', 'watch',
    ...['forward-discovery', 'forward-use', 'hint', 'incoming-discovery', 'incoming-use', 'select'].map(name => `stream friends/packaged-access@1/${name}`)].sort());
  deactivate();
});

test('without the remote-exec protocol the caller still finishes starting: proxies.list answers at once, saying remote execution is unavailable, and the rest keeps working', async t => {
  const h = await host(t);
  t.after(deactivate);
  const handle = h.coda.handle;
  h.coda.handle = (kind, operation, ...rest) => {
    if (kind === 'remote-exec/machine@1') throw new Error('没有这个协议');
    return handle(kind, operation, ...rest);
  };
  h.coda.list = async kind => { throw Object.assign(new Error(`没有协议：${kind}`), { code: 'not_found' }); };
  await activate(h.coda);
  const page = h.open();
  page.tell({ type: 'proxies.list', rid: 'p', friend: `ed25519:${'1'.repeat(64)}` });
  page.tell({ type: 'grants.list', rid: 'g' });
  await replied(page, 'p');
  await replied(page, 'g');
  const reply = rid => page.got.find(m => m.rid === rid);
  assert.equal(reply('p')?.ok, false);
  assert.match(reply('p').error, /这台没装远程执行插件/);
  assert.equal(reply('g')?.ok, true);
  assert.deepEqual(await h.self.get('policy.get')({}), { pausedKinds: [] });
  assert.equal((await h.self.get('grants.list')({})).corrupt, null, 'the holder is not affected');
});

test('a caller that fails to start with the protocol present is reported by its own reason, never as the plugin not being installed', async t => {
  const h = await host(t);
  t.after(deactivate);
  const handle = h.coda.handle;
  h.coda.handle = (kind, operation, ...rest) => {
    if (kind === 'remote-exec/machine@1') throw new Error('磁盘满了');
    return handle(kind, operation, ...rest);
  };
  await activate(h.coda);
  const page = h.open();
  page.tell({ type: 'proxies.list', rid: 'p', friend: `ed25519:${'1'.repeat(64)}` });
  await replied(page, 'p');
  assert.equal(page.got[0].ok, false);
  assert.match(page.got[0].error, /磁盘满了/);
  assert.doesNotMatch(page.got[0].error, /没装/);
});

test('borrowed.list and borrowed.refresh answer the borrowed targets with their quota, and the records of the resource board, with nothing borrowed', async t => {
  const h = await host(t);
  t.after(deactivate);
  await activate(h.coda);
  assert.deepEqual(await h.self.get('borrowed.list')({}), { targets: [] });
  assert.deepEqual(await h.self.get('borrowed.refresh')({ force: true }), { targets: [], records: [] });
  const page = h.open();
  page.tell({ type: 'borrowed.list', rid: 'b1' });
  await replied(page, 'b1');
  assert.deepEqual(page.got.find(m => m.rid === 'b1'), { type: 'reply', rid: 'b1', ok: true, value: { targets: [] } });
});

test('deactivation cancels retraction retries even when graph sync failed to start', async t => {
  const { coda } = await host(t, null);
  t.after(deactivate);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  coda.serveTunnel = async () => { throw new Error('registration failed'); };
  coda.delete = async ({ kind }) => {
    if (kind === 'friends/packaged-access@1') return;
    attempts++;
    throw new Error('host unavailable');
  };
  await activate(coda);
  t.mock.timers.tick(600_000);
  await Promise.resolve();
  assert.equal(attempts, 2);
  deactivate();
  t.mock.timers.tick(600_000);
  assert.equal(attempts, 2);
});

test('好友详情只读本机收到的模型通知，沿用 Accord 翻页，不增加 self 操作', async t => {
  const h = await host(t);
  t.after(deactivate);
  await activate(h.coda);
  assert.equal(h.self.has('models.received'), false);
  const author = 'ed25519:' + '1'.repeat(64), recipient = 'ed25519:' + '2'.repeat(64);
  const id = '4222bb00-2222-4444-aaaa-111111111111', api = 'anthropic-messages';
  const accord = { kind: 'coda/accord@1', id: 'local' }, kind = 'coda/model-use-notice';
  const record = { author, kind, id, version: 5, audience: [recipient], body: { v: 3, api, capability: 'model-use', grantId: id,
    target: { kind: api, holder: 'rig', id }, displayName: '测试服务' } };
  h.coda.get = async () => ({ spec: { author: recipient }, status: {
    certificate: { root: recipient, active: true }, friends: [{ author, certified: true, bound: true }],
  } });
  const inputs = [];
  h.coda.query = async (target, op, input) => {
    assert.deepEqual(target, accord);
    assert.equal(op, 'records');
    inputs.push(input);
    return input.cursor ? { records: [record], truncated: false } : { records: [], truncated: true, nextCursor: 'second' };
  };
  const page = h.open();
  page.tell({ type: 'models.received', rid: 'read', author, recipient });
  await replied(page, 'read');
  const first = { author, kind, limit: 200, includeAudience: true };
  assert.deepEqual(inputs, [first, { ...first, cursor: 'second' }]);
  assert.deepEqual(page.got[0].value, { services: [{ api, holder: 'rig', id, version: 5, name: '测试服务' }], truncated: false });
});

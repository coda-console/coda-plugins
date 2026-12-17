// Opt in with the read-only backend archive in packaged-cross-root.md.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import * as wire from '@coda-console/protocol/friend-packaged-access-v1';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import locations from '@coda-console/protocol/vectors/friend-packaged-location-v1.json' with { type: 'json' };
import manifest from '../../../plugins/friends/package.json' with { type: 'json' };
import { KIND_PACKAGED_ADDRESS as kind } from '../../../plugins/friends/lib/outbox.mjs';
import { KIND, PROFILE, INBOUND, OUTBOUND, matchesPeer } from '../../../plugins/friends/lib/packaged-receiver.mjs';

const archive = process.env.CODA_PACKAGED_ARCHIVE;
const backend = path => import(join(archive, 'backend', path));
const { start } = await backend('test/application.mjs');
const { shippedPlugins } = await backend('test/shipped-plugins.mjs');
const { until } = await backend('test/until.mjs');
const { readPlugin } = await backend('src/components/plugins/plugin-rules.mjs');
const { networkDirectory, nodeCaller } = await backend('src/components/network/node.mjs');
const { generateIdentity, signCert, signRecord, verifyRecord } = await backend('src/domain/accord.mjs');
const { crossingAt } = await backend('src/crossing/index.mjs');
const { mobileServer } = await backend('src/transport/mobile.mjs');
const { friendStreamOf } = await backend('src/transport/record-streams.mjs');
const { withPackagedBinding } = await backend('src/application/packaged-location.mjs');
const { gateway, friendStreams } = records;
const scope = 'coda-tailnet/isolated';
assert.equal(kind, 'friends/packaged-address');
assert.ok(manifest.contributes.reservedAccordKinds.includes(kind));
assert.ok(!manifest.contributes.protocolImplementations.includes(KIND));
const uses = { 'friends/social@1': ['read', 'publish'], 'coda/accord@1': ['read', 'publish'] };
const contributes = structuredClone(manifest.contributes);
delete contributes.records; // No CLI resource refresh in the isolated host.
contributes.protocols.push(gateway);
contributes.protocolImplementations.push(KIND);
contributes.friendStreams.push(...friendStreams);
const operations = `
  const accord = { kind: 'coda/accord@1', id: 'local' };
  const probe = (name, fn) => coda.protocols.register('probe', name, fn);
  probe('publish', input => coda.call(accord, 'publish', input));
  probe('read', input => coda.query(accord, 'records', input));`;
const social = `
  probe('social', async ({ name, input }) => {
    const [row] = await coda.list('friends/social@1', { scope: 'local' });
    const ref = { kind: 'friends/social@1', id: row.id };
    return name === 'records' ? coda.query(ref, name, input) : coda.call(ref, name, input);
  });`;
const registration = `
  probe('put', key => coda.put({ kind: '${KIND}', key }, { spec: {} }));
  probe('drop', key => coda.delete({ kind: '${KIND}', key }));`;

// As in backend/test/friend-four-machine: real SQLite, worker, HTTP entry and crossing.
// The state node and the handoff of trusted evidence are test fixtures.
async function machine(t, name, link, root = generateIdentity()) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-'));
  const catalog = new Map([...shippedPlugins()].map(([id, plugin]) => [id, { ...plugin, startup: false }]));
  for (const id of ['friends', 'other']) {
    const at = join(dir, id);
    if (id === 'friends') {
      cpSync(new URL('../../../plugins/friends/', import.meta.url), at, { recursive: true });
      writeFileSync(join(at, 'package.json'), JSON.stringify({ ...manifest, main: 'probe.mjs', contributes }));
      appendFileSync(join(at, 'main.mjs'), '\nexport { graphSync };');
      writeFileSync(join(at, 'probe.mjs'), `
        import { createAddressPublisher, gatewayCandidate } from './lib/packaged-address.mjs';
        import { activate as real, friendRounds, graphSync } from './main.mjs';
        export { deactivate } from './main.mjs';
        export async function activate(coda) {
          let native;
          await real({ ...coda, serve(name, handler) {
            if (name === 'graph-sync') native = handler;
            return coda.serve(name, handler);
          } });
          ${operations}
          ${registration}
          const facts = friendRounds();
          let publisher, candidate;
          const context = input => ({ ...input, signal: new AbortController().signal });
          const push = async ({ root, item }) => {
            const body = JSON.stringify({ v: 1, id: 'owner', op: 'push', input: { peer: null, items: [item] } });
            return (await native(new Request('http://local/v1', { method: 'POST', body }),
              { caller: { principal: { owner: true, subject: root } } })).json();
          };
          probe('native', push);
          probe('sync', async ({ root, peer }) => {
            await graphSync.sync();
            return facts.current(root, peer)?.roundId ?? null;
          });
          // 在一次真实发布落库后、工作进程收到结果前插入本人关轮。
          let close;
          const transport = { async call(ref, op, input, options) {
            const result = await coda.call(ref, op, input, options);
            if (close && input.audience.length) {
              const reply = await push(close);
              if (reply.result.results[0] !== 'stored' || !options.signal.aborted) throw new Error('close missed');
            }
            return result;
          } };
          probe('address', input => {
            publisher ??= createAddressPublisher(transport, facts, input.local.key, input.peer.machine);
            close = input.close;
            return publisher.publish(context(input));
          });
          probe('withdraw', () => publisher.withdraw());
          probe('cancelled', () => candidate.signal.aborted);
          probe('candidate', ({ row, input }) => {
            candidate = gatewayCandidate(row, context(input), facts);
            return candidate && { id: candidate.id, roundId: candidate.roundId };
          });
        }`);
    } else {
      mkdirSync(at);
      writeFileSync(join(at, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', main: 'main.mjs', uses }));
      writeFileSync(join(at, 'main.mjs'), 'export function activate(coda) {' + operations + social + '}');
    }
    catalog.set(id, { ...readPlugin(at, { kind: 'builtin' }), startup: false });
  }
  const extensions = { role: () => null, friendClient: () => false,
    friend: sender => sender.entrance === 'friend' ? { device: 'node:' + sender.node, scope } : null };
  const app = await start({ root: join(dir, 'state'), serviceID: randomUUID(), plugins: { catalog }, pluginHost: { leaseMs: Infinity }, extensions });
  const { service } = app, { friends, providers: { pluginHost: host } } = service;
  const m = { service, friends, link, online: true, node: 'n-' + name, ip: '100.64.0.' + name, entered: [], root, peers: [] };
  const net = networkDirectory(service.root), secret = randomBytes(32);
  mkdirSync(net, { recursive: true });
  writeFileSync(join(net, 'proof.key'), secret.toString('hex'));
  const entry = mobileServer(service, { devices: { device: () => null }, entries: [] });
  entry.on('request', req => {
    m.entered.push(req.method + ' ' + req.url);
    if (req.method === 'GET' && req.url === '/v1/accord/binding') m.headers = req.headers;
  });
  await new Promise(resolve => entry.listen(0, '127.0.0.1', resolve));
  m.port = entry.address().port;
  m.sign = sender => {
    const value = Buffer.from(JSON.stringify(sender)).toString('base64url');
    return { 'x-coda-space-peer': value, 'x-coda-space-proof': createHmac('sha256', secret).update(value).digest('hex') };
  };
  const node = createServer((req, res) => {
    const path = new URL(req.url, 'http://node').pathname;
    const reply = (value, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const peers = m.peers.map(({ node, ip, online }) => ({ node, ip, online, tags: [] }));
    if (path === '/backends') return reply({ owners: {} });
    if (path === '/status') return reply({ state: 'online', node: m.node, ip: m.ip });
    if (path === '/peers') return reply({ peers: link ? [] : peers });
    if (path === '/links') return reply({ links: m.joined ? [{ link, node: m.node, state: 'online', peers }] : [] });
    if (link && path === '/links/' + link && req.method === 'POST') { m.joined = true; return reply({}); }
    const prefix = (link ? '/links/' + link : '') + '/dial/';
    const peer = m.peers.find(p => path.startsWith(prefix + p.ip + '/'));
    if (!peer) return reply({}, 404);
    if (!peer.online) return reply({ error: 'offline' }, 502);
    const sender = { node: m.node, ...peer.link ? { link: peer.link } : { entrance: 'friend' } };
    const { authorization, host, ...headers } = req.headers;
    const out = request({ hostname: '127.0.0.1', port: peer.port, method: req.method, path: req.url.slice(prefix.length + peer.ip.length),
      headers: { ...headers, ...peer.sign(sender) } }, answer => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); });
    out.on('error', () => res.destroy());
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  // Relay the existing single-hop graph-sync upgrade, as in backend/test/friend-tunnel-world.
  node.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy());
    const [, ip, path] = /\/dial\/([^/]+)(\/.*)$/.exec(req.url);
    const peer = m.peers.find(p => p.ip === ip);
    if (!peer?.online) return socket.destroy();
    const sender = { node: m.node, ...peer.link ? { link: peer.link } : { entrance: 'friend' } };
    const { authorization, host, ...headers } = req.headers;
    const out = request({ hostname: '127.0.0.1', port: peer.port, path, headers: { ...headers, ...peer.sign(sender) } });
    out.on('upgrade', (res, remote, head) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ' + res.headers.upgrade + '\r\n\r\n');
      socket.write(head);
      remote.on('error', () => remote.destroy());
      remote.on('close', () => socket.destroy());
      socket.on('close', () => remote.destroy());
      socket.pipe(remote).pipe(socket);
    });
    out.on('response', res => { res.resume(); socket.destroy(); });
    out.on('error', () => socket.destroy());
    out.end();
  });
  await new Promise(resolve => node.listen(join(net, 'control.sock'), resolve));
  t.after(async () => {
    service.recordDirectoryHost.stop();
    for (const server of [node, entry]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await app.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  service.crossingModule = crossingAt(service.root);
  m.crossing = service.crossing();
  m.dispatch = t.mock.method(service.protocolCalls, 'open');
  m.live = t.mock.method(host, 'runningStreams');
  m.open = t.mock.method(m.crossing, 'openFriendStream');
  friends.networkScope = () => scope;
  friends.friendScope = () => 'coda-space/' + name;
  m.key = friends.delegationKey();
  const cert = signCert({ key: m.key, from: Date.now() - 1000, until: Date.now() + 3600000 }, m.root.privateKey);
  friends.setCert({ root: m.root.author, cert, establishAnchor: true });
  service.packagedAccess = { profile: PROFILE, wire };
  for (const id of ['friends', 'other']) service.plugins.install(id);
  host.listening(service.serviceID);
  m.probe = (method, input, plugin = 'friends') => host.contribute(plugin, 'probe', method, input);
  m.check = (row, input) => m.probe('candidate', { row, input });
  m.sync = () => m.probe('sync', { root: root.author, peer: m.peer.root.author });
  m.push = async item => {
    const reply = await m.probe('native', { root: root.author, item });
    assert.deepEqual(reply.result.results, ['stored']);
  };
  m.register = async () => { m.record = await m.probe('put', 'first'); };
  return m;
}

async function connect(m, peer) {
  m.peer = peer;
  m.peers.push(peer);
  m.channel = m.link ? 'link:' + m.link : 'node:' + peer.node;
  if (m.link) await m.friends.joinLink({ authKey: randomUUID(), linkId: m.link, scope, peerNode: peer.node, expectedAuthor: peer.root.author });
  m.dial = { ...m.link ? { link: m.link } : {}, ip: peer.ip, port: 8443 };
  m.read = () => m.crossing.readBinding(m.dial);
  m.snapshot = async () => (await m.service.recordDirectoryHost.request(m.channel, { v: 1, type: 'snapshot' })).records.filter(row => row.kind === kind);
  m.candidates = async () => (await m.probe('read', { kind, author: m.friends.boundMachine(m.channel), includeAudience: true })).records;
}

async function round(c, b) {
  const roundId = randomBytes(16).toString('hex');
  for (const m of [c, b]) {
    await m.push({ lane: 'claim', record: signRecord({
      author: m.root.author, kind: 'coda/friend-claim', id: m.peer.root.author, version: 1,
      body: { roundId, role: m === c ? 'init' : 'accept' },
    }, m.root.privateKey) });
    if (m === c) assert.equal(await c.sync(), null);
  }
  for (const m of [c, b]) assert.equal(await m.sync(), roundId);
  return roundId;
}

// Only host evidence and capability handoff are simulated.
async function evidence(m) {
  const { friends, service, channel } = m;
  const local = { ...friends.certInfo(), id: service.serviceID };
  const peer = { ...inbound(m), cert: friends.entries.get(channel)?.binding?.cert };
  const gateways = service.protocols.list(KIND).map(row => ({ ...row, owner: service.protocols.self() }));
  const online = await friends.packagedEndpoint(channel) === m.node;
  const head = stored(m, peer.machine, local.key);
  const current = online && friends.adminRoot() === local.root
    && friends.reservedBy(kind)?.plugin === 'friends' && service.plugins.current('friends').protocolImplementations.some(row => row.kind === KIND);
  return { local, peer, gateways, current, supported: true,
    version: head?.source === channel && !head.gone ? head.version : undefined };
}

function original(m) {
  return m.friends.directory.get({ author: m.friends.boundMachine(m.channel), kind, id: m.key });
}

async function admit(m) {
  const { peer } = m;
  const token = peer.link ? undefined : peer.friends.registerInvite({ scope, expectedAuthor: m.root.author }).bindingToken;
  return m.crossing.putBinding(m.dial, m.binding, token);
}

const renew = m => m.crossing.putBinding(m.dial, m.binding, undefined, { renew: true });

function inbound(m) {
  const { root, extensions } = m.service;
  const caller = nodeCaller(root, m.headers, extensions.role, extensions.friend, extensions.friendClient);
  assert.equal(caller.device, m.channel);
  return m.friends.boundFriend(caller, { runtime: true });
}

async function denied(m, direction, reachedService) {
  // Re-read the sender from a fresh, real node-signed GET. No incoming business request.
  if (direction === 'incoming') await m.peer.read();
  const context = direction === 'incoming' ? { headers: m.headers } : { channel: m.channel };
  m.live.mock.resetCalls();
  await assert.rejects(withPackagedBinding(m.service, { ...context, direction, root: m.peer.root.author,
    signal: new AbortController().signal }, assert.fail), { code: 'forbidden' });
  assert.equal(m.live.mock.callCount(), Number(reachedService));
  if (reachedService) {
    const [call] = m.live.mock.calls;
    assert.deepEqual(call.arguments, ['friends', KIND, Object.keys(gateway.streams)]);
    assert.equal(call.result, null);
  }
}

function stored(m, author, id) {
  const db = new DatabaseSync(join(m.service.root, 'product.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT source, version, gone FROM directory_records WHERE kind=? AND author=? AND id=?').get(kind, author, id);
  } finally { db.close(); }
}

async function candidate(m) {
  const { peer } = m;
  const rows = await m.snapshot();
  assert.equal(rows.length, 1);
  const [signed] = rows;
  assert.equal(verifyRecord(signed).ok, true);
  assert.equal(signed.author, inbound(m).machine);
  assert.equal(signed.cert, undefined);
  assert.deepEqual(signed.audience, [m.key]);
  assert.equal(signed.kind, kind);
  assert.equal(signed.id, m.key);
  assert.equal(verifyRecord({ ...signed, body: { id: randomUUID() } }).ok, false);
  await until(() => m.friends.get(signed)?.record.version === signed.version, 'signed address');
  const projection = await m.candidates();
  const { sig, ...visible } = signed;
  assert.deepEqual(projection, [{ ...visible, local: false }]);
  const [{ body: { id } }] = projection;
  wire.checkShape('UUID', id);
  // Only the test observer can compare against the other database.
  assert.deepEqual(signed.body, { id: peer.record.id });
  assert.notEqual(id, peer.service.serviceID);
  assert.equal(peer.service.protocols.get(KIND, id).provider, 'friends');
  assert.equal(m.service.protocols.get(KIND, id), null);
  const row = stored(m, peer.key, m.key);
  assert.equal(row.source, m.channel);
  assert.equal(row.version, signed.version);
  const context = await evidence(m), raw = original(m);
  assert.deepEqual(raw.record, signed);
  assert.deepEqual(await m.check(raw, context), { id, roundId: m.roundId });
  await assert.rejects(m.check({ ...raw, node: 'node:wrong' }, context));
  await assert.rejects(m.check({ ...raw, record: projection[0] }, context));
  await assert.rejects(m.check({ ...raw, record: { ...signed, body: { id: randomUUID() } } }, context));
  const path = [m.channel, scope, KIND].map(encodeURIComponent).join('/');
  for (const name of OUTBOUND) {
    const parse = value => friendStreamOf({ url: 'http://local/' + path + '/' + value + '/streams/' + name });
    assert.throws(() => parse(''), { code: 'not_found' });
    const { stream } = parse(id);
    assert.deepEqual(stream.record, { kind: KIND, id });
  }
  return projection[0];
}

function noBusiness(m) {
  assert.equal(m.open.mock.callCount(), 0);
  assert.equal(m.entered.filter(path => path.includes('/streams/')).length, 0);
  assert.equal(m.dispatch.mock.callCount(), 0);
}

for (const linked of ['C', 'B']) test('cross-root candidate only, link on ' + linked, async t => {
  const c = await machine(t, '1', linked === 'C' ? 'to-b' : null);
  const b = await machine(t, '2', linked === 'B' ? 'to-c' : null);
  await connect(c, b);
  await connect(b, c);
  b.binding = await c.read();
  c.binding = await b.read();
  await admit(b);
  assert.equal(inbound(c).rootAuthor, b.root.author);
  assert.equal(inbound(b), null);
  await denied(b, 'incoming', false);
  await assert.rejects(renew(c), { code: 'forbidden' });
  assert.deepEqual(await c.snapshot(), []);
  await admit(c);
  await c.register();
  await b.register();
  assert.deepEqual(await c.candidates(), []);
  const input = { kind, id: b.key, body: { id: c.record.id }, signer: 'machine', expectAuthor: c.key, audience: [b.key] };
  await assert.rejects(c.probe('publish', input, 'other'), /归插件 friends/);
  await assert.rejects(c.probe('publish', { ...input, body: {}, audience: [] }, 'other'), /归插件 friends/);
  await assert.rejects(c.probe('publish', { ...input, kind: 'friends/unreserved' }), /机器钥匙只签/);
  await assert.rejects(c.probe('publish', { ...input, expectAuthor: c.root.author }), /预期的作者/);
  for (const [name, args] of [['records', { kind }], ['publish', { kind, id: input.id, body: input.body }], ['retract', { kind }]]) {
    await assert.rejects(c.probe('social', { name, input: args }, 'other'), /保留类型/);
  }
  await assert.rejects(c.probe('address', await evidence(c)));
  assert.deepEqual(await b.snapshot(), []);
  c.roundId = b.roundId = await round(c, b);
  await c.probe('address', await evidence(c));
  assert.deepEqual(await c.read(), b.binding);
  assert.deepEqual(await b.read(), c.binding);
  await b.probe('address', await evidence(b));
  for (const m of [c, b]) {
    assert.deepEqual(await renew(m), { ok: true, author: m.root.author });
    assert.equal(inbound(m).rootAuthor, m.peer.root.author);
    assert.equal(await m.friends.packagedEndpoint(m.channel), m.node);
    await denied(m, 'incoming', true);
    await denied(m, 'outgoing', true);
    m.received = await candidate(m);
    rejectCandidate(m, m === c ? OUTBOUND : INBOUND);
    assert.ok(m.entered.includes('POST /v1/directory'));
  }
  assert.deepEqual([c, b].map(m => m.entered.filter(path => path === 'PUT /v1/accord/binding').length), [2, 3]);
  await assert.rejects(c.probe('read', { kind }, 'other'), /归插件 friends/);
  if (!b.link) {
    // Same R as C, different certified machine. Both admitted on B.
    const x = await machine(t, '3', null, c.root);
    b.peers.push(x);
    await connect(x, b);
    x.binding = await b.crossing.readBinding({ ip: x.ip, port: 8443 });
    await admit(x);
    const { bindingToken } = x.friends.registerInvite({ scope, expectedAuthor: b.root.author });
    await b.crossing.putBinding({ ip: x.ip, port: 8443 }, await x.read(), bindingToken);
    await x.register();
    assert.equal(inbound(x).rootAuthor, b.root.author);
    assert.equal(b.friends.boundAuthor('node:' + x.node), c.root.author);
    assert.deepEqual(await x.snapshot(), []);
    assert.deepEqual(await x.candidates(), []);
    const wrong = await evidence({ ...b, channel: 'node:' + x.node });
    assert.equal(wrong.peer.machine, x.key);
    wrong.version = stored(b, c.key, b.key).version;
    await assert.rejects(b.check({ ...original(b), node: wrong.peer.channel }, wrong), /binding/);
    noBusiness(x);
    await c.read(); // subsequent checks at B concern C, not X
  }

  b.online = false;
  assert.equal(await c.friends.packagedEndpoint(c.channel), null);
  const offline = await evidence(c);
  await assert.rejects(c.check(original(c), offline));
  await assert.rejects(c.probe('address', offline));
  const before = b.entered.filter(path => path === 'GET /v1/accord/binding').length;
  await assert.rejects(c.read(), { status: 502 });
  assert.equal(b.entered.filter(path => path === 'GET /v1/accord/binding').length, before);
  assert.deepEqual(await c.candidates(), [c.received]);
  rejectCandidate(c, OUTBOUND);
  b.online = true;

  if (!b.link) {
    // Removing a node hides an existing signed address, without changing the GET.
    await b.friends.remove(b.channel);
    await until(() => stored(b, b.key, c.key).version > c.received.version, 'withdraw after unbind');
    assert.equal(await b.probe('cancelled', {}), true);
    assert.equal(inbound(b), null);
    assert.deepEqual(await c.read(), b.binding);
    await assert.rejects(renew(c), { code: 'forbidden' });
    assert.deepEqual(await c.snapshot(), []);
    await denied(b, 'incoming', false);
    rejectCandidate(c, OUTBOUND);
    await admit(c);
    assert.deepEqual(await c.snapshot(), []);
    assert.equal(await b.sync(), b.roundId);
    assert.equal(await b.probe('cancelled', {}), true);
    await b.probe('address', await evidence(b));
    c.received = await candidate(c);
    b.received = await candidate(b);
  }

  const old = original(c);
  await b.probe('drop', 'first');
  assert.equal(b.service.protocols.get(KIND, c.received.body.id), null);
  await denied(b, 'incoming', false);
  await assert.rejects(b.probe('address', await evidence(b)), /forbidden/);
  b.record = await b.probe('put', 'second');
  assert.notEqual(b.record.id, c.received.body.id);
  assert.deepEqual(await c.candidates(), [c.received]);
  assert.deepEqual((await c.snapshot())[0].body, c.received.body);
  rejectCandidate(c, OUTBOUND);
  await b.probe('address', await evidence(b));
  const replacement = await candidate(c);
  const latest = await evidence(c);
  await assert.rejects(c.check(old, latest));
  rejectCandidate(c, OUTBOUND, replacement);
  assert.ok(replacement.version > c.received.version);
  await denied(b, 'incoming', true);

  const prior = original(c);
  const withdrawn = await b.probe('withdraw', {});
  assert.ok(withdrawn.version > replacement.version);
  assert.deepEqual(await c.snapshot(), []);
  await until(() => !c.friends.get(replacement), 'withdrawal');
  assert.deepEqual(await c.candidates(), []);
  assert.equal(stored(b, b.key, c.key).version, withdrawn.version);
  assert.equal(stored(c, b.key, c.key).gone, 1);
  const gone = await evidence(c);
  assert.equal(await c.check(original(c), gone), null);
  await assert.rejects(c.check(prior, gone), /binding/);
  rejectCandidate(c, OUTBOUND, replacement);

  const close = signRecord({ kind: 'coda/friend-close', author: b.root.author, id: c.root.author + '/' + b.roundId,
    version: 1, body: { roundId: b.roundId } }, b.root.privateKey);
  assert.equal(await b.probe('cancelled', {}), false);
  const closing = { ...await evidence(b), close: { root: b.root.author, item: { lane: 'close', record: close } } };
  await assert.rejects(b.probe('address', closing), /aborted/i);
  assert.ok(stored(b, b.key, c.key).version > withdrawn.version);
  assert.deepEqual(await c.snapshot(), []);
  assert.equal(await b.probe('cancelled', {}), true);
  const closed = await evidence(b);
  await assert.rejects(b.check(original(b), closed), /forbidden/);
  await assert.rejects(b.probe('address', closed), /forbidden/);

  assert.equal(await c.sync(), null);
  await until(() => stored(c, c.key, b.key).version > b.received.version, 'withdraw after synced close');
  const another = generateIdentity();
  const cert = signCert({ key: c.key, from: Date.now() - 1000, until: Date.now() + 60000 }, another.privateKey);
  assert.throws(() => c.friends.setCert({ root: another.author, cert }), { code: 'accord_root_conflict' });
  c.friends.clearCert();
  await denied(c, 'incoming', false);
  await assert.rejects(c.probe('address', await evidence(c)));
  assert.equal((await b.read()).author, c.key);
  assert.equal(inbound(b).rootAuthor, c.root.author); // B still holds the prior certificate
  assert.deepEqual(await renew(b), { ok: true, author: b.root.author });
  assert.deepEqual(await b.snapshot(), []);
  rejectCandidate(b, INBOUND);
  noBusiness(b);
  noBusiness(c);
});

// Local parsing only. No business packet or preflight is sent to try the path.
function rejectCandidate(m, streams, received = m.received) {
  const channel = m.friends.list().find(one => one.node === m.channel);
  const local = { key: m.key, root: m.friends.rootAuthor() };
  const candidate = { ...inbound(m), record: received.body };
  assert.equal(matchesPeer(channel, candidate, local, streams), false);
  assert.throws(() => wire.decode('GatewayProof', Buffer.from(wire.canonical(received))), /invalid/);
}

test('the two friend streams cannot carry a same-root preflight', () => {
  assert.deepEqual(friendStreams, [{ kind: KIND, streams: OUTBOUND }]);
  for (const { query } of [locations.receiver, locations.provider]) {
    const select = { kind: KIND, name: 'select', id: query.recordId, method: 'POST', suffix: '', search: '' };
    const bytes = Buffer.from(wire.canonical(query));
    assert.deepEqual(wire.decodeGatewayQuery(select, bytes), query);
    for (const name of OUTBOUND) {
      assert.throws(() => wire.decodeGatewayQuery({ ...select, name }, bytes), /invalid/);
      assert.throws(() => wire.decodeStream({ ...select, name }, bytes), /invalid/);
    }
  }
});

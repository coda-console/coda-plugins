// Opt in with the read-only backend and npm installs in packaged-cross-root.md.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID, sign } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as wire from '@coda-console/protocol/friend-packaged-access-v1';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import locations from '@coda-console/protocol/vectors/friend-packaged-location-v1.json' with { type: 'json' };
import manifest from '../../../plugins/friends/package.json' with { type: 'json' };
import { KIND_PACKAGED_ADDRESS as kind } from '../../../plugins/friends/lib/outbox.mjs';
import { DISCOVERY, KIND, matchesPeer, supportsProfile } from '../../../plugins/friends/lib/packaged-receiver.mjs';

const archive = process.env.CODA_PACKAGED_ARCHIVE;
const backend = path => import(join(archive, 'backend', path));
const { shippedPlugins } = await backend('test/shipped-plugins.mjs');
const { until } = await backend('test/until.mjs');
const { readPlugin } = await backend('src/components/plugins/plugin-rules.mjs');
const { API_LEVEL, usesRefusal } = await backend('src/components/plugins/plugin-extensions.mjs');
// The use stream (cut 3 ②) and the friend sidebar (③, API Level 92) in the archived backend: without them use stays closed.
const useHost = existsSync(join(archive, 'backend/src/application/packaged-use.mjs'));
const sidebarHost = useHost && API_LEVEL >= 92;
// The friend's writes and lookups (cut 4 ①, API Level 93): the holder takes apply and receipt.
const submitHost = useHost && API_LEVEL >= 93;
const FULL = 'root-lock-revoke-receipt-view/1';
const { networkDirectory, nodeCaller } = await backend('src/components/network/node.mjs');
const { generateIdentity, signCert, signRecord, verifyRecord } = await backend('src/domain/accord.mjs');
const { OPENING_HEADER, decodeAndVerifyOpeningTicket } = await backend('src/domain/friend-tunnel.mjs');
const { crossingAt } = await backend('src/crossing/index.mjs');
const { mobileServer } = await backend('src/transport/mobile.mjs');
const { friendStreamOf } = await backend('src/transport/record-streams.mjs');
const { MachineRecord, machineFacts } = await backend('src/components/machine-status/machine-record.mjs');
const { streamPath } = await backend('src/adapters/http-stream.mjs');
const { MAX_PROOF_BYTES, encodeWirePayload, sha256Body, signPersonProof } = await backend('src/domain/action-ticket.mjs');
const protocol = join(archive, 'node_modules/@coda-console/protocol');
const { default: archived } = await import(join(protocol, 'package.json'), { with: { type: 'json' } });
assert.equal(archived.name, '@coda-console/protocol');
assert.equal(archived.version, manifest.dependencies[archived.name]);
const legacyProtocol = join(archive, 'legacy/node_modules/@coda-console/protocol');
const { default: legacyLock } = await import(join(archive, 'legacy/package-lock.json'), { with: { type: 'json' } });
assert.equal(legacyLock.packages['node_modules/@coda-console/protocol'].integrity,
  'sha512-OxIPgic8mt1Ra20xwGWUAuXJN8uURfx0eAra99EQkY75RLPHeABW5GQffmLx+cIrx/Gjbyu65qTimrZftZNd3Q==');
const legacyWire = await import(join(legacyProtocol, 'friend-packaged-access-v1.mjs'));
const codec = await import(join(protocol, 'friend-packaged-access-v1.mjs'));
assert.equal(typeof codec.checkGatewayAddress, 'function');
assert.equal(supportsProfile(codec, DISCOVERY), true);
const { default: vectors } = await import(join(protocol, 'vectors/friend-packaged-discovery-v1.json'), { with: { type: 'json' } });
const { withPackagedBinding } = await backend('src/application/packaged-location.mjs');
const { gateway, friendStreams } = records;
const scope = 'coda-tailnet/isolated';
assert.equal(kind, 'friends/packaged-address');
assert.ok(manifest.contributes.reservedAccordKinds.includes(kind));
assert.ok(manifest.contributes.protocolImplementations.includes(KIND));
const uses = { 'friends/social@1': ['read', 'publish'], 'coda/accord@1': ['read', 'publish'] };
const isolated = structuredClone(manifest);
delete isolated.contributes.records; // No CLI resource refresh in the isolated host.
const names = Object.keys(gateway.streams);
const INBOUND = ['select', 'forward-discovery', 'forward-use'], OUTBOUND = ['incoming-discovery', 'incoming-use'];

// Collect the archived cases without launching their runner watchdog. Export test fixtures only.
const fixture = import.meta.resolve(join(archive, 'backend/test/friend-four-machine.test.mjs'));
const { collect } = await backend('test/suite.mjs');
collect(fileURLToPath(fixture));
const hook = registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  return url === fixture ? { ...loaded, source: loaded.source.toString().replace("import './processes.mjs';", '') +
    '\nexport { trialReceiver, isolatedLoader, pair, listed, listing, refusedStreams };' } : loaded;
} });
const { trialReceiver, isolatedLoader, pair, listed, listing, refusedStreams } = await import(fixture).finally(() => hook.deregister());

test('neither the shipped nor the isolated friends manifest can open a holder stream', async t => {
  const ordinary = readPlugin(fileURLToPath(new URL('../../../plugins/friends/', import.meta.url)), { kind: 'builtin' });
  const b = await machine(t, '2', null);
  await b.register();
  const trial = b.service.plugins.current(b.record.provider);
  const { host } = records;
  const refusal = (plugin, need, definition) => usesRefusal(plugin, host.name, need, definition, false);
  assert.match(refusal(ordinary, { stream: 'accept-discovery' }, host), /权限组 accept-discovery/);
  for (const stream of Object.keys(host.streams)) assert.ok(refusal(trial, { stream }, host), stream);
  assert.ok(refusal(trial, 'read', host));
});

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

// As in backend/test/friend-four-machine: real SQLite, worker, HTTP entry and crossing.
// The state node and the handoff of trusted evidence are test fixtures.
async function machine(t, name, link, root = generateIdentity(), trial) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-'));
  const catalog = new Map([...shippedPlugins()].map(([id, plugin]) => [id, { ...plugin, startup: false }]));
  const plugins = trial?.native ? [] : ['friends', 'other'];
  for (const id of plugins) {
    const at = join(dir, id);
    if (id === 'friends') {
      cpSync(new URL('../../../plugins/friends/', import.meta.url), at, { recursive: true });
      const installed = join(at, 'node_modules/@coda-console/protocol');
      if (trial?.legacy) {
        rmSync(installed, { recursive: true });
        cpSync(legacyProtocol, installed, { recursive: true });
      }
      writeFileSync(join(at, 'package.json'), JSON.stringify({ ...isolated, main: 'probe.mjs' }));
      writeFileSync(join(at, 'probe.mjs'), `
        import protocol from '@coda-console/protocol/package.json' with { type: 'json' };
        import * as wire from '@coda-console/protocol/friend-packaged-access-v1';
        import { DISCOVERY, supportsProfile } from './lib/packaged-receiver.mjs';
        import { gatewayCandidate } from './lib/packaged-address.mjs';
        import { friendRounds } from './main.mjs';
        import { activate as friends } from './main.mjs';
        import { current, start, stop } from './packaged.mjs';
        const real = async api => { await friends(api); return current(); };
        export async function activate(coda) {
          let last, hold, release, queued, late;
          const sources = new Map();
          const handlers = new Map();
          // 收尾照常交给宿主，另留一份给探针提前执行；执行过的不再执行。
          let clean;
          const api = { ...coda, onDispose(fn) { let done; clean = () => done ??= fn(); coda.onDispose(clean); }, async call(ref, op, input, options) {
            const result = await coda.call(ref, op, input, options);
            if (input.kind === '${kind}' && input.audience.length && hold) {
              if (hold === 'close') {
                if (!options.signal.aborted) await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
              } else await release.promise;
            }
            return result;
          }, async stream(kind, name, handler) {
            const handle = await coda.stream(kind, name, handler);
            if (kind === '${KIND}') {
              handlers.set(name, handler);
              if (name === 'incoming-use') last = handle;
            }
            return handle;
          } };
          let registration = await real(api);
          ${operations}
          // 只直接检查插件拒绝分支。不给正文，不经任何开流或查权路径。
          probe('guards', async () => {
            const [row] = await coda.list('${KIND}', { scope: 'local' });
            const record = { kind: '${KIND}', id: row.id };
            const ctx = { record, caller: { plugin: 'friends' }, signal: new AbortController().signal };
            const refused = {};
            for (const [name, handler] of handlers) {
              try { await handler(new Request('http://stream/', { method: 'POST' }), ctx); }
              catch (error) { refused[name] = error.code; }
            }
            return refused;
          });
          probe('ordinary', async ({ record, name, method, suffix, search, body, delegateFriend }) => {
            try {
              await coda.openStream(record, name, { method, suffix, search, body, delegateFriend,
                headers: { 'content-type': 'application/json' } });
            } catch (error) { return error.code; }
          });
          probe('missing', async () => { await last.dispose(); return {}; });
          probe('dispose', async () => { await stop(); await clean(); return {}; });
          probe('duplicate', async () => {
            const other = await import('./packaged.mjs?another');
            await other.start(api);
            return {};
          });
          probe('stop', async () => { await stop(); return {}; });
          probe('start', async () => { registration = await start(api); return {}; });
          probe('failAfterPut', () => start({ ...api, watch() { throw new Error('no watch'); } }));
          probe('fail', () => start({ ...api, stream(kind, name, handler) {
            if (name === 'incoming-discovery') throw new Error('interrupted');
            return api.stream(kind, name, handler);
          } }));
          probe('protocol', () => ({
            url: import.meta.resolve('@coda-console/protocol/friend-packaged-access-v1'),
            name: protocol.name, version: protocol.version, discovery: supportsProfile(wire, DISCOVERY),
            address: typeof wire.checkGatewayAddress, query: typeof wire.checkMutualQuery, proof: typeof wire.checkMutualProof,
          }));
          const facts = friendRounds();
          // One outstanding term per worker. Retain the actual signal across both probe calls.
          let term;
          probe('round', ({ root, peer, machine, role }) => {
            if (!role) return facts.current(root, peer, machine)?.roundId ?? null;
            const current = friendRounds(role).current(root, peer, machine);
            if (!current) return null;
            const { signal, ...snapshot } = current;
            term = signal;
            return snapshot;
          });
          probe('ended', async () => {
            const signal = term;
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            return signal.aborted;
          });
          let candidate;
          probe('hold', mode => {
            hold = mode;
            release = Promise.withResolvers();
            queued = Promise.withResolvers();
            return {};
          });
          probe('queued', () => queued.promise);
          probe('release', () => { hold = null; release.resolve(); return late; });
          probe('cancelled', () => candidate.ended);
          probe('expired', token => {
            sources.get(token).abort();
            sources.delete(token);
            return Date.now();
          });
          probe('address', ({ token, input, row }) => {
            const source = new AbortController();
            sources.set(token, source);
            const evidence = { ...input, signal: source.signal };
            if (row === undefined) {
              const result = registration.addressContext(evidence, 'publish');
              if (hold === 'replace') {
                if (late) queued.resolve(true);
                else late = result.then(() => 'accepted', error => error.name);
              }
              return result;
            }
            candidate = gatewayCandidate(row, registration.addressContext(evidence), facts);
            // Listen, as a host using the candidate does. On Node 24 a composite signal nobody listens to holds its
            // sources weakly and is read only lazily: once the round's own signal is aborted and collected, reading it
            // finds nothing aborted.
            if (candidate) {
              const held = candidate;
              held.ended = held.signal.aborted;
              held.signal.addEventListener('abort', () => { held.ended = true; }, { once: true });
            }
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
  for (const [id, { manifest, files = {} }] of Object.entries(trial?.extra ?? {})) {
    const at = join(dir, id);
    mkdirSync(at);
    writeFileSync(join(at, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', ...manifest }));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(at, file), text);
    catalog.set(id, { ...readPlugin(at, { kind: 'builtin' }), startup: false });
  }
  const space = trial?.space ?? { name, members: [] };
  const extensions = { role: sender => sender.tags?.includes(space.name)
    ? { role: 'backend', device: 'backend:' + sender.owner, space: 'coda-space/' + space.name } : null, friendClient: () => false,
    friend: sender => sender.entrance === 'friend' ? { device: 'node:' + sender.node, scope } : null };
  const launch = trial?.start ?? (await isolatedLoader({ host: { profile: DISCOVERY, wire: codec } })).start;
  const app = await launch({ root: join(dir, 'state'), serviceID: randomUUID(), plugins: { catalog }, pluginHost: { leaseMs: Infinity }, extensions,
    assemble: trial?.assemble });
  const { service } = app, { friends, providers: { pluginHost: host } } = service;
  const m = { service, id: service.serviceID, friends, link, online: true, node: 'n-' + name, ip: '100.64.0.' + name,
    entered: [], arrivals: [], root, peers: [] };
  space.members.push(m);
  const net = networkDirectory(service.root), secret = randomBytes(32);
  mkdirSync(net, { recursive: true });
  writeFileSync(join(net, 'proof.key'), secret.toString('hex'));
  const entry = mobileServer(service, { devices: { device: auth => auth === 'Bearer owner' ? 'phone' : null }, entries: [] });
  m.entry = entry;
  entry.on('request', req => {
    if (req.url.includes('/streams/') && req.headers['x-coda-space-peer']) {
      const caller = nodeCaller(service.root, req.headers, extensions.role, extensions.friend, extensions.friendClient);
      m.arrivals.push([req.url, caller.device, req.headers['x-coda-person-proof'], req.headers.authorization]);
    }
    m.entered.push(req.method + ' ' + req.url);
    if (req.method === 'GET' && req.url === '/v1/accord/binding') m.headers = req.headers;
  });
  await new Promise(resolve => entry.listen(0, '127.0.0.1', resolve));
  m.port = entry.address().port;
  m.url = 'http://127.0.0.1:' + m.port;
  m.sign = sender => {
    const value = Buffer.from(JSON.stringify(sender)).toString('base64url');
    return { 'x-coda-space-peer': value, 'x-coda-space-proof': createHmac('sha256', secret).update(value).digest('hex') };
  };
  const node = createServer((req, res) => {
    const path = new URL(req.url, 'http://node').pathname;
    const reply = (value, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const peers = m.peers.map(({ node, ip, online }) => ({ node, ip, online, tags: [] }));
    if (path === '/backends') return reply({ owners: Object.fromEntries(space.members.map(at =>
      [at.id, { name: at.node, connected: at.online }])) });
    if (path === '/status') return reply({ state: 'online', node: m.node, ip: m.ip });
    if (path === '/peers') return reply({ peers: link ? [] : peers });
    if (path === '/links') return reply({ links: m.joined ? [{ link, node: m.node, state: 'online', peers }] : [] });
    if (link && path === '/links/' + link && req.method === 'POST') { m.joined = true; return reply({}); }
    const prefix = (link ? '/links/' + link : '') + '/dial/';
    const forward = /^\/forward\/([^/]+)(\/.*)$/.exec(req.url);
    const peer = forward ? space.members.find(at => at !== m && at.id === forward[1])
      : m.peers.find(p => path.startsWith(prefix + p.ip + '/'));
    if (!peer) return reply({}, 404);
    if (!peer.online) return reply({ error: 'offline' }, 502);
    const sender = forward ? { node: m.node, owner: m.id, tags: [space.name] }
      : { node: m.node, ...peer.link ? { link: peer.link } : { entrance: 'friend' } };
    const { authorization, host, ...headers } = req.headers;
    // Tests may hold a request back before it goes out (`block`), or let it through and drop what comes back (`cut`).
    if (m.block?.(req.url)) { req.resume(); return res.destroy(); }
    const cut = m.cut?.(req.url);
    const out = request({ hostname: '127.0.0.1', port: peer.port, method: req.method,
      path: forward ? forward[2] : req.url.slice(prefix.length + peer.ip.length),
      headers: { ...headers, ...peer.sign(sender) } }, answer => {
      if (cut) { answer.resume(); answer.on('end', () => res.destroy()); return; }
      res.writeHead(answer.statusCode, answer.headers); answer.pipe(res);
    });
    out.on('error', () => res.destroy());
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  // Relay the existing single-hop graph-sync upgrade, as in backend/test/friend-tunnel-world.
  node.on('upgrade', async (req, socket) => {
    socket.on('error', () => socket.destroy());
    const [, ip, path] = /\/dial\/([^/]+)(\/.*)$/.exec(req.url);
    const peer = m.peers.find(p => p.ip === ip);
    if (!peer?.online) return socket.destroy();
    const { ticket } = decodeAndVerifyOpeningTicket(req.headers[OPENING_HEADER], { now: Date.now() });
    const graph = ticket?.endpoint.plugin === 'friends' && ticket.endpoint.name === 'graph-sync';
    const gate = graph && (m.graphGate ?? peer.graphGate);
    if (gate) {
      gate.reached.resolve();
      await gate.release.promise;
    }
    const sender = { node: m.node, ...peer.link ? { link: peer.link } : { entrance: 'friend' } };
    const { authorization, host, ...headers } = req.headers;
    const out = request({ hostname: '127.0.0.1', port: peer.port, path, headers: { ...headers, ...peer.sign(sender) } });
    out.on('upgrade', (res, remote, head) => {
      if (graph) m.graphRoute = ticket.route;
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
    await m.source?.finish();
    if (m.instance) await viewPost(m, m.instance + '/stop', {});
    // Release any outstanding worker observation before the host drains calls.
    if (trial && !trial.native) {
      await m.probe('dispose', {});
      await m.observed?.ended;
    }
    m.machine?.close();
    service.recordDirectoryHost.stop();
    for (const server of [node, entry]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await app.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  service.crossingModule = crossingAt(service.root, (owner, subject) => friends.coreClaim(owner, subject, service.serviceID));
  m.crossing = service.crossing();
  m.dispatch = t.mock.method(service.protocolCalls, 'open');
  m.live = () => host.runningStreams('friends', KIND, names);
  const readGrants = service.accessGrants.list.bind(service.accessGrants), initial = readGrants();
  assert.deepEqual(initial.grants, []);
  m.unchanged = () => assert.deepEqual(readGrants(), initial);
  // The one-time approval of a packaged transaction went with cleanup step 1 (coda#3501): nothing of it is left to watch.
  m.business = ['list', 'packagedStatus'].map(name => t.mock.method(service.accessGrants, name));
  m.business.push(t.mock.method(host, 'streamRecord'));
  m.open = t.mock.method(m.crossing, 'openFriendStream');
  friends.networkScope = () => scope;
  friends.friendScope = () => 'coda-space/' + space.name;
  m.key = friends.delegationKey();
  m.cert = signCert({ key: m.key, from: Date.now() - 1000, until: Date.now() + 3600000 }, m.root.privateKey);
  friends.setCert({ root: m.root.author, cert: m.cert, establishAnchor: true });
  if (trial) await publishMachine(m);
  for (const id of [...plugins, ...Object.keys(trial?.extra ?? {})]) service.plugins.install(id);
  assert.equal(service.plugins.installedRows().has('friends'), !trial?.native);
  host.listening(service.serviceID);
  m.probe = (method, input, plugin = 'friends') => host.contribute(plugin, 'probe', method, input);
  m.check = row => withAddress(m, send => send(row ?? null));
  m.pair = () => ({ root: friends.rootAuthor(), peer: friends.boundAuthor(m.channel), machine: friends.boundMachine(m.channel) });
  m.current = () => m.probe('round', m.pair());
  m.register = async (restart = false) => {
    if (restart) await m.probe('start', {});
    else {
      await m.probe('read', { kind });
      const from = createRequire(join(dir, 'friends/packaged.mjs'));
      const path = from.resolve('@coda-console/protocol/friend-packaged-access-v1');
      assert.equal(path, join(realpathSync(dir), 'friends/node_modules/@coda-console/protocol/friend-packaged-access-v1.mjs'));
      m.installedWire = await import(path);
      const { url, ...checks } = await m.probe('protocol', {});
      assert.equal(fileURLToPath(url), path);
      const mutual = trial?.legacy ? 'undefined' : 'function';
      assert.deepEqual(checks, { name: archived.name, version: trial?.legacy ? '6.72.0' : archived.version, discovery: !trial?.legacy,
        address: 'function', query: mutual, proof: mutual });
      if (trial?.legacy) {
        assert.deepEqual(service.protocols.list(KIND), []);
        assert.equal(m.live(), null);
        await assert.rejects(m.probe('start', {}), /unsupported/);
        return;
      }
    }
    const rows = service.protocols.list(KIND);
    assert.equal(rows.length, 1);
    [m.record] = rows;
    wire.checkShape('UUID', m.record.id);
    assert.equal(m.record.provider, 'friends');
    assert.deepEqual(m.record.spec, {});
    assert.deepEqual(m.record.status, {});
    assert.ok(m.live().current());
  };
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

// ProductAPIFriendGraphTransport opens a local view without loading its page.
async function viewPost(m, path, input) {
  const response = await signedPost(m, path, JSON.stringify(input));
  const reply = await response.json();
  assert.equal(response.status, 200, JSON.stringify(reply));
  return reply;
}

async function openGraph(m) {
  const { instance } = await viewPost(m, '/v1/plugins/friends/views/friends/instances', { context: { session: null, args: null } });
  assert.ok(instance);
  m.instance = '/v1/plugins/friends/instances/' + instance;
  const path = m.instance + '/services/graph-sync/v1';
  const envelope = (op, input) => ({ v: 1, id: randomUUID(), op, input: { peer: null, ...input } });
  const exchange = async request => {
    const { result, ...reply } = await viewPost(m, path, request);
    assert.deepEqual(reply, { v: 1, id: request.id, ok: true });
    return result;
  };
  m.push = async (item, checkAudience = false) => {
    const request = envelope('push', { items: [item] });
    if (checkAudience) {
      const refused = await signedPost(m, path, JSON.stringify(request), m.root, m.peer.key);
      assert.equal(refused.status, 401);
      assert.equal((await refused.json()).error.code, 'proof_audience_mismatch');
      assert.deepEqual((await m.scan()).heads, []);
    }
    assert.deepEqual(await exchange(request), { results: ['stored'] });
  };
  m.scan = () => exchange(envelope('scan', { cursor: null, limit: 16 }));
  // Only send the heads returned by this machine's own scan back to its service.
  m.fact = async sig => {
    const { epoch, heads } = await m.scan();
    const head = heads.find(h => h.sig === sig);
    if (!head) return null;
    const { reset, items } = await exchange(envelope('fetch', { epoch, heads: [head] }));
    assert.equal(reset, false);
    return items[0];
  };
  assert.deepEqual((await m.scan()).heads, []);
}

async function round(init, accept, version = 1, afterInit, ready) {
  const roundId = randomBytes(16).toString('hex');
  const claims = {};
  for (const m of [init, accept]) {
    const record = signRecord({
      author: m.root.author, kind: 'coda/friend-claim', id: m.peer.root.author, version,
      body: { roundId, role: m === init ? 'init' : 'accept' },
    }, m.root.privateKey);
    const role = m.service.packagedAccess.gatewayRole;
    if (role) claims[role] = record;
    const item = { lane: 'claim', record };
    await m.push(item, m === init && version === 1);
    if (m === init) {
      assert.deepEqual(await until(() => accept.fact(record.sig), 'init at accepting worker'), item);
      await afterInit?.(roundId);
    }
  }
  await Promise.all([init, accept].map(async m => {
    m.roundId = await until(m.current, 'worker aligned by direct graph sync');
    assert.equal(m.roundId, roundId);
    assert.deepEqual(m.graphRoute, [m, m.peer].map(one => ({ author: one.root.author, machine: one.key })));
    const role = m.service.packagedAccess.gatewayRole;
    if (role) assert.deepEqual(await m.probe('round', { ...m.pair(), role }), { roundId, closed: false, ...claims });
    await ready?.(m);
  }));
}

// The transport of this snapshot to the worker is simulated. Local admission is checked by the archive.
async function binding(m, direction, requireCandidate, inspect, upstream = new AbortController().signal) {
  if (direction === 'incoming') await m.peer.read();
  const context = direction === 'incoming' ? { headers: m.headers } : { channel: m.channel };
  return withPackagedBinding(m.service, { ...context, direction, root: m.peer.root.author,
    signal: upstream, requireCandidate }, async (snapshot, signal, verify) => {
    await verify();
    const { wire, profile } = m.service.packagedAccess;
    wire.checkLocalBinding(snapshot, { profile, direction, endpoint: m.node, root: m.root.author, key: m.key,
      serviceID: m.service.serviceID, recordId: m.record.id, current: !signal.aborted,
      peer: { machine: m.peer.key, rootAuthor: m.peer.root.author, endpoint: m.peer.node, channel: m.channel, scope } }, Date.now());
    return inspect(snapshot, signal);
  });
}

// Bridge one real guard only. Normal return also aborts the signal in guarded.finally.
async function withAddress(m, work, upstream) {
  let notified;
  try {
    return await binding(m, 'outgoing', false, ({ local, peer, record }, signal) => {
      const token = randomUUID();
      const gateways = m.service.protocols.list(KIND).map(row => ({ ...row, owner: record.owner }));
      // The fixture knows both installations on disk. No worker state crosses this boundary.
      const supported = [m, m.peer].every(one => {
        const owner = one.friends.reservedBy(kind);
        const { wire } = one.service.packagedAccess;
        return owner?.active && owner.plugin === 'friends' && typeof wire.checkGatewayAddress === 'function'
          && supportsProfile(wire, DISCOVERY) && supportsProfile(one.installedWire, DISCOVERY);
      });
      const input = { local, peer, gateways, current: !signal.aborted, supported };
      return work(row => {
        signal.throwIfAborted();
        if (row !== undefined) {
          const head = stored(m, peer.machine, local.key);
          if (head?.source === m.channel && !head.gone) input.version = head.version;
        }
        signal.addEventListener('abort', () => {
          const start = Date.now();
          notified = m.probe('expired', token).then(at => {
            if (row === undefined) console.log(m.node, 'guard → worker (ms)', at - start);
          });
        }, { once: true });
        return m.probe('address', { token, input, row });
      }, input);
    }, upstream);
  } finally { await notified; }
}

// Keep the assertion window inside this single bounded verification. No renewal.
async function handoff(m, row) {
  const upstream = new AbortController(), ready = Promise.withResolvers(), release = Promise.withResolvers();
  const pending = withAddress(m, async send => {
    await send(row);
    ready.resolve();
    return release.promise;
  }, upstream.signal);
  const ended = pending.catch(error => error);
  await Promise.race([ready.promise, pending]);
  const source = {
    async finish() { release.resolve(); return ended; },
    async cancel() { upstream.abort(); await assert.rejects(pending); },
    async invalidated() { await assert.rejects(pending); },
  };
  if (row === undefined) m.source = source;
  return source;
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

async function denied(m, direction, requireCandidate = false) {
  await assert.rejects(binding(m, direction, requireCandidate, assert.fail), { code: 'forbidden' });
}

async function heldCandidate(m, direction) {
  const entered = Promise.withResolvers(), late = Promise.withResolvers();
  const pending = binding(m, direction, true, (_, signal) => { entered.resolve(signal); return late.promise; });
  const active = await Promise.race([entered.promise, pending]);
  const rejected = assert.rejects(pending, { code: 'forbidden' });
  return { async rejectLate() {
    assert.ok(active.aborted);
    late.resolve('late');
    await rejected;
  } };
}

function stored(m, author, id) {
  const db = new DatabaseSync(join(m.service.root, 'product.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT source, version, gone FROM directory_records WHERE kind=? AND author=? AND id=?').get(kind, author, id);
  } finally { db.close(); }
}

function withdrawal(m, before) {
  const { record } = m.friends.directory.get({ kind, author: m.key, id: m.peer.key });
  assert.ok(record.version > before);
  assert.equal(verifyRecord(record).ok, true);
  assert.equal(wire.checkGatewayAddress(record, { author: m.key, audience: m.peer.key,
    version: stored(m, m.key, m.peer.key).version, current: true }), null);
  return record;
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
  const raw = original(m);
  assert.deepEqual(raw.record, signed);
  assert.deepEqual(await m.check(raw), { id, roundId: m.roundId });
  for (const direction of ['incoming', 'outgoing']) {
    assert.equal(await binding(m, direction, true, snapshot => snapshot.candidate), id);
  }
  await assert.rejects(m.check({ ...raw, node: 'node:wrong' }));
  await assert.rejects(m.check({ ...raw, record: projection[0] }));
  await assert.rejects(m.check({ ...raw, record: { ...signed, body: { id: randomUUID() } } }));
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
  noDispatch(m);
}

function noDispatch(m) {
  assert.equal(m.dispatch.mock.callCount(), 0);
  for (const method of m.business) assert.equal(method.mock.callCount(), 0);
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
  await denied(b, 'incoming');
  await assert.rejects(renew(c), { code: 'forbidden' });
  assert.deepEqual(await c.snapshot(), []);
  await admit(c);
  await c.register();
  await b.register();
  await denied(c, 'outgoing', true);
  const first = b.live();
  await assert.rejects(b.probe('start', {}), /conflict/);
  await assert.rejects(b.probe('duplicate', {}), /conflict/);
  assert.ok(first.current());
  assert.deepEqual(b.service.protocols.list(KIND), [b.record]);
  assert.deepEqual(await c.candidates(), []);
  const input = { kind, id: b.key, body: { id: c.record.id }, signer: 'machine', expectAuthor: c.key, audience: [b.key] };
  await assert.rejects(c.probe('publish', input, 'other'), /归插件 friends/);
  await assert.rejects(c.probe('publish', { ...input, body: {}, audience: [] }, 'other'), /归插件 friends/);
  await assert.rejects(c.probe('publish', { ...input, kind: 'friends/unreserved' }), /机器钥匙只签/);
  await assert.rejects(c.probe('publish', { ...input, expectAuthor: c.root.author }), /预期的作者/);
  for (const [name, args] of [['records', { kind }], ['publish', { kind, id: input.id, body: input.body }], ['retract', { kind }]]) {
    await assert.rejects(c.probe('social', { name, input: args }, 'other'), /保留类型/);
  }
  await assert.rejects(handoff(c));
  assert.deepEqual(await b.snapshot(), []);
  await openGraph(c);
  await openGraph(b);
  await round(c, b);
  b.service.packagedAccess.wire = { ...codec, checkGatewayAddress: undefined };
  await assert.rejects(handoff(c), /forbidden/);
  assert.equal(stored(c, c.key, b.key), undefined);
  b.service.packagedAccess.wire = legacyWire;
  await assert.rejects(handoff(c), /forbidden/);
  assert.equal(stored(c, c.key, b.key), undefined);
  b.service.packagedAccess.wire = codec;
  await handoff(c);
  assert.deepEqual(await c.read(), b.binding);
  assert.deepEqual(await b.read(), c.binding);
  await handoff(b);
  for (const m of [c, b]) {
    assert.deepEqual(await renew(m), { ok: true, author: m.root.author });
    assert.equal(inbound(m).rootAuthor, m.peer.root.author);
    assert.equal(await m.friends.packagedEndpoint(m.channel), m.node);
    m.received = await candidate(m);
    assert.deepEqual(await m.probe('guards', {}), {
      select: 'forbidden', 'incoming-discovery': 'unsupported', 'forward-discovery': 'unsupported',
      'incoming-use': 'unsupported', 'forward-use': 'unsupported',
    });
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
    const other = { ...b, peer: x, channel: 'node:' + x.node };
    await withAddress(other, async (send, input) => {
      assert.equal(input.peer.machine, x.key);
      input.version = stored(b, c.key, b.key).version;
      await assert.rejects(send({ ...original(b), node: input.peer.channel }), /binding/);
    });
    const [forC] = await c.snapshot();
    await handoff(other);
    const [forX] = await x.snapshot();
    assert.deepEqual(forX.audience, [x.key]);
    assert.deepEqual(forX.body, forC.body);
    await other.source.cancel();
    await until(() => stored(b, b.key, x.key).version > forX.version, 'withdraw only for X');
    withdrawal(other, forX.version);
    assert.deepEqual(await c.snapshot(), [forC]);
    noBusiness(x);
    await c.read(); // subsequent checks at B concern C, not X
  }

  b.online = false;
  assert.equal(await c.friends.packagedEndpoint(c.channel), null);
  await denied(c, 'outgoing', true);
  const before = b.entered.filter(path => path === 'GET /v1/accord/binding').length;
  await assert.rejects(c.read(), { status: 502 });
  assert.equal(b.entered.filter(path => path === 'GET /v1/accord/binding').length, before);
  assert.deepEqual(await c.candidates(), [c.received]);
  rejectCandidate(c, OUTBOUND);
  b.online = true;

  if (!b.link) {
    // Removing a node hides an existing signed address, without changing the GET.
    await b.friends.remove(b.channel);
    await b.source.invalidated();
    await until(() => stored(b, b.key, c.key).version > c.received.version, 'withdraw after unbind');
    assert.equal(await b.probe('cancelled', {}), true);
    assert.equal(inbound(b), null);
    assert.deepEqual(await c.read(), b.binding);
    await assert.rejects(renew(c), { code: 'forbidden' });
    assert.deepEqual(await c.snapshot(), []);
    await denied(b, 'incoming');
    rejectCandidate(c, OUTBOUND);
    await admit(c);
    assert.deepEqual(await c.snapshot(), []);
    assert.equal(await until(b.current, 'worker round after rebind'), b.roundId);
    assert.equal(await b.probe('cancelled', {}), true);
    await handoff(b);
    c.received = await candidate(c);
    b.received = await candidate(b);
  }

  const old = original(c);
  // Hold inspections open on both machines. Local stream loss and remote withdrawal
  // independently invalidate the host's result, even if the callback ignores abort.
  const remote = await heldCandidate(c, 'outgoing');
  const local = await heldCandidate(b, 'incoming');
  await b.probe('missing', {});
  await local.rejectLate();
  assert.equal(first.current(), false);
  assert.equal(b.live(), null);
  await denied(b, 'incoming');

  await b.source.invalidated();
  assert.equal(await b.current(), b.roundId);
  assert.deepEqual(b.service.protocols.list(KIND), [b.record]);
  assert.equal(verifyRecord(old.record).ok, true);
  await until(() => stored(b, b.key, c.key).version > c.received.version, 'withdraw after stream loss');
  const lost = withdrawal(b, c.received.version);
  assert.deepEqual(await c.snapshot(), []);
  await until(() => !original(c), 'stream loss replicated');
  await remote.rejectLate();
  await denied(c, 'outgoing', true);
  await assert.rejects(c.check(old));
  await b.probe('stop', {});
  assert.equal(await b.probe('cancelled', {}), true);
  assert.deepEqual(b.service.protocols.list(KIND), []);
  await denied(b, 'incoming');
  await assert.rejects(b.probe('fail', {}), /interrupted/);
  assert.deepEqual(b.service.protocols.list(KIND), []);
  assert.equal(b.live(), null);
  await assert.rejects(b.probe('failAfterPut', {}), /no watch/);
  assert.deepEqual(b.service.protocols.list(KIND), []);
  await b.register(true);
  assert.equal(first.current(), false);
  assert.notEqual(b.record.id, c.received.body.id);
  assert.equal(await b.probe('cancelled', {}), true);
  assert.equal(await b.current(), b.roundId);
  // The old write has committed, but its reply is still inside the worker.
  // Deliver the next guard before allowing that write to observe cancellation.
  await b.probe('hold', 'replace');
  const delayed = assert.rejects(handoff(b));
  await until(() => stored(b, b.key, c.key).version > lost.version, 'old UUID committed');
  const stale = (await c.snapshot())[0];
  assert.equal(stale.body.id, b.record.id);
  await b.probe('stop', {});
  await delayed;
  await b.register(true);
  assert.notEqual(stale.body.id, b.record.id);
  const next = handoff(b);
  await Promise.race([b.probe('queued', {}), next.then(() => assert.fail('new write bypassed old reply'))]);
  assert.equal(stored(b, b.key, c.key).version, stale.version);
  assert.equal(await b.probe('release', {}), 'AbortError');
  await next;
  b.received = await candidate(b);
  const replacement = await candidate(c);
  await assert.rejects(c.check(old));
  rejectCandidate(c, OUTBOUND, replacement);
  assert.ok(replacement.version > stale.version);
  await assert.rejects(c.check({ node: c.channel, record: stale }));
  assert.ok(b.live().current());

  const prior = original(c);
  assert.equal(await b.source.finish(), undefined);
  const withdrawn = await until(() => {
    const row = stored(b, b.key, c.key);
    return row.version > replacement.version && row;
  }, 'withdraw on normal return');
  withdrawal(b, replacement.version);
  assert.deepEqual(await c.snapshot(), []);
  await until(() => !c.friends.get(replacement), 'withdrawal');
  assert.deepEqual(await c.candidates(), []);
  assert.equal(stored(b, b.key, c.key).version, withdrawn.version);
  assert.equal(stored(c, b.key, c.key).gone, 1);
  assert.equal(await c.check(original(c)), null);
  await assert.rejects(c.check(prior), /binding/);
  rejectCandidate(c, OUTBOUND, replacement);

  const close = signRecord({ kind: 'coda/friend-close', author: b.root.author, id: c.root.author + '/' + b.roundId,
    version: 1, body: { roundId: b.roundId } }, b.root.privateKey);
  const held = await handoff(b, original(b));
  assert.equal(await b.probe('cancelled', {}), false);
  await b.probe('hold', 'close');
  const aborted = assert.rejects(handoff(b), /aborted/i);
  await until(() => stored(b, b.key, c.key).version > withdrawn.version, 'address committed before close');
  await b.push({ lane: 'close', record: close });
  await aborted;
  assert.ok(stored(b, b.key, c.key).version > withdrawn.version);
  assert.deepEqual(await c.snapshot(), []);
  assert.equal(await b.probe('cancelled', {}), true);
  await held.finish();
  await assert.rejects(b.check(original(b)), /forbidden/);
  await assert.rejects(handoff(b), /forbidden/);

  await until(async () => await c.current() === null, 'close at C');
  await until(() => stored(c, c.key, b.key).version > b.received.version, 'withdraw after synced close');
  const another = generateIdentity();
  const cert = signCert({ key: c.key, from: Date.now() - 1000, until: Date.now() + 60000 }, another.privateKey);
  assert.throws(() => c.friends.setCert({ root: another.author, cert }), { code: 'accord_root_conflict' });
  c.friends.clearCert();
  await denied(c, 'incoming');
  await denied(c, 'outgoing');
  assert.equal((await b.read()).author, c.key);
  assert.equal(inbound(b).rootAuthor, c.root.author); // B still holds the prior certificate
  assert.deepEqual(await renew(b), { ok: true, author: b.root.author });
  assert.deepEqual(await b.snapshot(), []);
  rejectCandidate(b, INBOUND);
  for (const m of [c, b]) {
    const live = m.live();
    await m.probe('dispose', {});
    assert.equal(live.current(), false);
    assert.deepEqual(m.service.protocols.list(KIND), []);
    noBusiness(m);
  }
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

// The host checks signal identity synchronously. Only this experiment bridges one
// worker result at a time. An invalidation is visible here only after the RPC returns.
async function observeRound(m) {
  const { root, peer, machine } = m.pair();
  const snapshot = await m.probe('round', { root, peer, machine, role: m.service.packagedAccess.gatewayRole });
  if (!snapshot) return null;
  const relay = new AbortController();
  const ended = m.probe('ended', {}).then(aborted => {
    assert.equal(aborted, true);
    relay.abort();
  });
  const term = { ...snapshot, signal: relay.signal };
  m.observed = { ...term, ended };
  m.currentTerm = (self, other, key) => self === root && other === peer && key === machine
    && !term.signal.aborted ? term : null;
  return m.observed;
}

async function publishMachine(m) {
  const { service } = m;
  const machine = new MachineRecord({ records: service.directoryRecords, self: () => service.serviceID, channel: 'stable',
    backend: () => ({ name: m.node, platform: 'darwin', arch: 'arm64', delegationKey: m.key }),
    facts: Promise.resolve(machineFacts({ platform: 'darwin' })), notes: () => null, conditions: () => [],
    clock: service.clock, watch: (kind, fn) => service.kernel.watch(kind, fn) });
  await machine.ready;
  m.machine = machine;
}

function sendRoute(c, route, owner = c.root) {
  const path = streamPath({ kind: records.host.name, id: c.service.serviceID }, 'route');
  return signedPost(c, path, codec.canonical(route), owner);
}

function signedPost(c, path, body, owner = c.root, machine = c.key) {
  const requestId = randomUUID(), method = 'POST';
  const proof = signPersonProof({ v: 1, id: randomUUID(), subject: owner.author, audience: { machine },
    requestId, method, path, bodyHash: sha256Body(body), iat: Date.now() - 1000, exp: Date.now() + 60000 }, owner.privateKey);
  return fetch(c.url + path, { method, body, headers: {
    authorization: 'Bearer owner', 'content-type': 'application/json', 'x-coda-request': requestId,
    'x-coda-person-proof': encodeWirePayload(proof, MAX_PROOF_BYTES),
  } });
}

async function ordinaryRecord(sender, phase) {
  const receiver = sender.peer;
  const social = (m, name, input) => m.probe('social', { name, input }, 'other');
  const key = { kind: 'x', id: randomUUID() };
  const ref = { ...key, author: sender.root.author };
  const read = async () => (await social(receiver, 'records', { ...ref, includeAudience: true })).records;
  const body = { from: sender.node, phase }, audience = [receiver.root.author];
  assert.deepEqual(await read(), []);
  const result = await social(sender, 'publish', { ...key, body, audience });
  assert.equal(result.state, 'synced');
  assert.equal(result.author, ref.author);
  const visible = await until(async () => {
    const rows = await read();
    return rows.length && rows;
  }, 'ordinary record via friends/social@1');

  // Only after the receiving plugin sees it, compare the signed originals at both ends.
  const { node, record } = receiver.friends.directory.get(ref);
  assert.equal(node, receiver.channel);
  assert.deepEqual(record, sender.friends.get(ref).record);
  assert.equal(verifyRecord(record).ok, true);
  const { sig, cert, ...projection } = record;
  assert.deepEqual(cert, sender.friends.certInfo().cert);
  assert.deepEqual(projection, { ...ref, body, audience, version: result.version });
  assert.deepEqual(visible, [{ ...projection, local: false }]);

  assert.deepEqual(await social(sender, 'retract', key), { state: 'retracted', count: 1 });
  await until(async () => (await read()).length === 0, 'ordinary record retracted at peer');
}

test('native host needs the current verifier and a membership watch on D', async t => {
  const term = new AbortController();
  for (const verifier of [legacyWire, { ...codec, checkReply: undefined }, codec]) {
    const trial = await trialReceiver(verifier, () => term.signal, verifier === codec ? {} : { watchMember: assert.fail });
    const d = await machine(t, '3', null, generateIdentity(), { native: true, start: trial.start });
    assert.deepEqual(await listing(d, d.root), []);
    await refusedStreams(d, d.root, ['route', 'start-discovery']);
  }
});

function membership(other, available = () => true) {
  return {
    memberCert: key => available() && key === other().key ? other().friends.certInfo().cert : null,
    watchMember(key, changed, abort) {
      assert.equal(key, other().key);
      return other().friends.watchPackaged(changed, abort);
    },
  };
}

for (const split of [false, true]) for (const linked of ['C', 'B'])
test('native mutual selection, link on ' + linked + (split ? ', D≠C' : ', D=C'), t => selection(t, linked, split));

for (const legacy of ['C', 'B', 'CB'])
test('legacy worker ' + legacy + ' cannot enable discovery', t => selection(t, 'C', false, legacy));

test('independent workers relay discover to A as the original bytes: A alone judges it, end to end, and refuses the rest', t =>
  selection(t, 'C', true, '', true));

async function selection(t, linked, split, legacy = '', discover = false) {
  const space = { name: 'r', members: [] };
  let connection = new AbortController(), certified = true;
  const channel = new AbortController();
  t.after(() => channel.abort());
  const term = evidence => evidence.direction === 'outgoing' ? channel.signal : connection.signal;
  const receiver = await trialReceiver({ ...codec }, term, {
    rounds: { current: (...args) => c.currentTerm?.(...args) }, ...split && membership(() => d, () => certified),
  });
  const c = await machine(t, '1', linked === 'C' ? 'to-b' : null, generateIdentity(), {
    start: receiver.start, space, legacy: legacy.includes('C'),
    assemble(service) {
      if (!split) return;
      service.packagedAccess.select = input => receiver.location.withPackagedSelection(service, input);
      service.packagedAccess['forward-discovery'] = input => receiver.location.answerPackagedForward(service, input, 'forward-discovery');
    },
  });
  const provider = await isolatedLoader({ host: { profile: vectors.profile, wire: { ...codec }, gatewayRole: 'provider',
    rounds: { current: (...args) => b.currentTerm?.(...args) } } });
  const providerSpace = { name: 'p', members: [] };
  const b = await machine(t, '2', linked === 'B' ? 'to-c' : null, generateIdentity(), {
    start: provider.start, space: providerSpace, legacy: legacy.includes('B'),
    assemble(service) {
      provider.location.startPackagedLocation(service.friends, service.actionContexts);
      service.packagedAccess.discovery = input => provider.location.answerPackagedDiscovery(service, input, undefined, 'incoming-discovery');
    },
  });
  const native = split && await trialReceiver({ ...codec }, term, membership(() => c));
  const d = split ? await machine(t, '3', null, c.root, { native: true, start: native.start, space }) : c;
  if (split) {
    assert.notEqual(d.key, c.key);
    assert.notEqual(d.id, c.id);
    assert.deepEqual(d.peers, []);
    assert.deepEqual(d.friends.list(), []);
  }
  await connect(c, b);
  await connect(b, c);
  b.binding = await c.read();
  c.binding = await b.read();
  await admit(b);
  await admit(c);
  await c.register();
  await b.register();
  await pair(d, c, 'receiver');
  await listed(d, d.root);
  for (const m of [c, b]) {
    if (m.record) await listed(m, m.root, KIND);
    else assert.deepEqual(await listing(m, m.root, KIND), []);
    const { wire } = m.service.packagedAccess;
    assert.equal(wire.checkGatewayAddress, codec.checkGatewayAddress);
    assert.equal(wire.checkMutualQuery, codec.checkMutualQuery);
    assert.equal(wire.checkMutualProof, codec.checkMutualProof);
  }
  if (split) {
    const kind = c.service.protocols.types.get(KIND).plural;
    const key = { kind, id: c.record.id };
    const [local] = c.service.directoryRecords.directory.find(key);
    assert.equal(local.record.author, c.id);
    assert.deepEqual(d.service.directoryRecords.directory.find(key).map(({ node, record }) => [node, record]),
      [[c.id, local.record]]);
  }
  const cross = d.crossing.openStream.bind(d.crossing);
  const hops = t.mock.method(d.crossing, 'openStream');
  const located = t.mock.method(d.service.packagedAccess.wire, 'checkGatewayProof');
  const owner = t.mock.method(c.service.packagedAccess.wire, 'checkForward');
  const accepted = t.mock.method(d.service.packagedAccess.wire, 'checkSelected');
  const challenges = [], dial = c.friends.openStream.bind(c.friends);
  const capture = async (peer, target, name, options, ...rest) => {
    const [body, copy] = options.body.tee();
    challenges.push(new Response(copy).arrayBuffer());
    return dial(peer, target, name, { ...options, body }, ...rest);
  };
  const open = t.mock.method(c.friends, 'openStream', capture);
  const verified = t.mock.method(c.service.packagedAccess.wire, 'checkMutualProof');
  const received = t.mock.method(b.service.packagedAccess.wire, 'checkMutualQuery');
  const machines = new Set([c, b, d]);
  // Only a gateway gathering holders' answers checks a Located.
  for (const m of machines) m.business.push(t.mock.method(m.service.packagedAccess.wire, 'checkLocated'));
  const route = (roundId = c.roundId) => ({ v: 1, profile: vectors.profile, r: c.root.author, p: c.friends.boundAuthor(c.channel),
    d: d.key, c: c.key, roundId, nonce: randomBytes(16).toString('hex') });
  const refuse = async (...args) => {
    const answer = await sendRoute(d, ...args);
    assert.notEqual(answer.status, 200);
    await answer.arrayBuffer();
  };
  const offers = [];
  for (const m of [c, b]) {
    const publish = m.friends.publish.bind(m.friends);
    t.mock.method(m.friends, 'publish', input => {
      const result = publish(input);
      if (input.kind === kind && input.audience.length) {
        offers.push(m.node);
        if (offers.length === 1) {
          assert.equal(stored(m.peer, m.peer.key, m.key), undefined);
          assert.equal(original(m), undefined);
        }
      }
      return result;
    });
  }
  const align = async (version, afterInit) => {
    const [init, accept] = linked === 'C' ? [c, b] : [b, c];
    const before = offers.length;
    await round(init, accept, version, afterInit, async m => {
      noDispatch(m);
      await handoff(m);
    });
    assert.deepEqual(offers.slice(before).sort(), [c.node, b.node]);
    for (const m of [c, b]) await candidate(m);
  };
  for (const m of [c, b]) {
    await openGraph(m);
    assert.deepEqual(await m.candidates(), []);
    noBusiness(m);
  }
  if (legacy) {
    await round(c, b);
    for (const m of [c, b]) {
      assert.equal((await observeRound(m)).roundId, m.roundId);
      if (m.record) await assert.rejects(handoff(m), /forbidden/);
      else await denied(m, 'outgoing');
      assert.deepEqual(await m.snapshot(), []);
    }
    assert.deepEqual(offers, []);
    await refuse(route());
    assert.equal(accepted.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(received.mock.callCount(), 0);
    assert.equal(verified.mock.callCount(), 0);
    noBusiness(b);
    for (const m of [c, b]) {
      noDispatch(m);
      m.unchanged();
      await ordinaryRecord(m, 'legacy');
      assert.equal(await m.current(), m.roundId);
    }
    return;
  }
  await align(1, async id => {
    for (const m of [c, b]) {
      assert.equal(await observeRound(m), null);
      assert.deepEqual(await m.candidates(), []);
    }
    await refuse(route(id));
    assert.equal(open.mock.callCount(), 0);
    assert.equal(received.mock.callCount(), 0);
    for (const m of [c, b]) noDispatch(m);
  });
  noBusiness(b);
  assert.equal(c.open.mock.callCount(), 0);
  noDispatch(c);
  await refuse(route()); // Addresses alone, no worker terms handed off.
  const firstC = await observeRound(c);
  assert.equal(firstC.roundId, c.roundId);
  await refuse(route(), generateIdentity());
  assert.equal(open.mock.callCount(), 0);
  const missingB = route();
  await refuse(missingB); // B has not supplied a term yet.
  assert.equal(open.mock.callCount(), 1);
  assert.equal(received.mock.callCount(), 0);
  const firstB = await observeRound(b);
  assert.equal(firstB.roundId, firstC.roundId);

  if (split) {
    // D's first contact needs only C's own proof. C still refuses Owner without its own source for D's certificate.
    certified = false;
    const before = hops.mock.callCount();
    await refuse(route());
    assert.equal(hops.mock.callCount(), before + 2);
    assert.equal(open.mock.callCount(), 1);
    certified = true;
  }

  const select = async request => {
    const start = hops.mock.callCount(), proofs = located.mock.callCount(), prior = accepted.mock.callCount();
    const before = open.mock.callCount(), checks = verified.mock.callCount();
    const response = await sendRoute(d, request);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, bytes.toString());
    const selected = codec.decode('Selected', bytes);
    codec.checkSelected(selected, request, Date.now());
    assert.deepEqual(Object.keys(selected).sort(), Object.keys(vectors.selected).sort());
    assert.deepEqual([selected.b, selected.bCert, selected.cCert], [b.key, b.friends.certInfo().cert, c.friends.certInfo().cert]);
    assert.equal(open.mock.callCount(), before + 1);
    assert.equal(verified.mock.callCount(), checks + 1);
    const [proof, query, snapshot, expected] = verified.mock.calls.at(-1).arguments;
    const [incoming, reverse, held] = received.mock.calls.at(-1).arguments;
    assert.deepEqual(incoming, query);
    codec.checkMutualQuery(query, reverse, held, Date.now());
    assert.deepEqual([reverse.peer.channel, snapshot.peer.channel], [b.channel, c.channel]);
    assert.deepEqual([proof.serviceID, proof.recordId, query.sender, query.senderRecordId],
      [b.service.serviceID, b.record.id, c.service.serviceID, c.record.id]);
    codec.checkMutualProof(proof, query, snapshot, { ...expected, requestHash: codec.digest(request),
      pending: codec.digest(query) }, Date.now());
    assert.equal(located.mock.callCount(), proofs + 1);
    assert.equal(accepted.mock.callCount(), prior + 1);
    const [location, challenge, heldGateway] = located.mock.calls.at(-1).arguments;
    codec.checkGatewayProof(location, challenge, heldGateway, Date.now());
    assert.deepEqual([challenge.sender, challenge.senderCert, location.serviceID, location.recordId, location.cert],
      [d.id, d.cert, c.id, c.record.id, c.cert]);
    const [packet, stream, principal] = owner.mock.calls.at(-1).arguments;
    assert.equal(stream, 'select');
    codec.checkForward(packet, stream, principal, Date.now());
    assert.deepEqual([packet.request, packet.owner.dCert], [request, d.cert]);
    assert.equal(sha256Body(codec.canonical(request)), 'sha256:' + packet.owner.requestHash);
    assert.equal(packet.owner.requestHash, query.requestHash);
    assert.equal(sha256Body(Buffer.from(await challenges.at(-1))), 'sha256:' + proof.requestHash);
    assert.ok(selected.exp <= proof.exp && proof.exp <= packet.owner.exp && packet.owner.exp <= location.exp);
    assert.equal(hops.mock.callCount(), start + (split ? 2 : 0));
    if (split) {
      for (const { arguments: [to, record, name, options] } of hops.mock.calls.slice(start)) {
        assert.deepEqual([to, record, name, options.headers],
          [{ owner: c.id }, { kind: KIND, id: c.record.id }, 'select', { 'content-type': 'application/json' }]);
      }
      assert.deepEqual(c.arrivals.slice(-2), Array(2).fill([streamPath(c.record, 'select'), 'backend:' + d.id, undefined, undefined]));
    }
    assert.deepEqual(b.arrivals.at(-1), [streamPath(b.record, 'incoming-discovery'), b.channel, undefined, undefined]);
    assert.equal(receiver.location.pendingCount(c.friends), 0);
    assert.throws(() => codec.checkSelected(selected, route(), Date.now()));
  };
  const first = route(firstC.roundId);
  await select(first);
  await refuse(first);
  assert.notEqual(c.root.author, b.root.author);
  if (discover) {
    const holderWire = { ...codec };
    const relay = t.mock.method(holderWire, 'checkRelay');
    const reads = t.mock.method(holderWire, 'decodeStream');
    const round = { ...firstB, signal: new AbortController().signal };
    const discovery = { ...membership(() => b), current: assert.fail };
    const holder = await isolatedLoader({ host: { profile: DISCOVERY, wire: holderWire }, discovery,
      currentRound: (p, r) => p === b.root.author && r === d.root.author && round });
    // A runs friends, as the pilot requires: B relays only to a member with a holder record and a friends gateway.
    const a = await machine(t, '4', null, b.root, { start: holder.start, space: providerSpace });
    Object.assign(b.service.packagedAccess, membership(() => a));
    await a.register();
    await pair(a, b, 'provider');
    await listed(a, b.root);
    await until(async () => {
      await b.service.recordDirectoryHost.follow();
      return b.service.protocolCalls.mirror.resolve({ kind: records.host.name, id: a.id }).owner === a.id
        && b.service.directoryRecords.named(b.service.protocols.types.get(KIND).plural, a.record.id).length;
    }, 'holder and its gateway on B');
    const spent = t.mock.method(a.service.actionContexts, 'consumeDiscovery');
    const start = streamPath({ kind: records.host.name, id: d.id }, 'start-discovery');
    const make = () => {
      const iat = Date.now();
      const request = { ...vectors.discover, r: d.root.author, p: b.root.author, d: d.key, c: c.key, b: b.key,
        audience: a.key, roundId: c.roundId, requestId: randomUUID(), proofId: randomBytes(16).toString('hex'), iat, exp: iat + 30000 };
      request.sig = sign(null, codec.signingBytes('Request', request), d.root.privateKey).toString('hex');
      return request;
    };
    const send = request => signedPost(d, start, codec.canonical(request));
    // A judges the discover B relays to it as A's directory record names it: nothing open for R, so nothing signed, and
    // D hears only unconfirmed.
    const request = make(), response = await send(request);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 409, bytes.toString());
    assert.deepEqual(codec.decode('Failure', bytes), { v: 1, profile: DISCOVERY, error: 'unconfirmed', effects: 'none' });
    assert.equal(relay.mock.callCount(), 1);
    assert.deepEqual(spent.mock.calls.map(call => [call.arguments[0].proofId, call.arguments[0].audience]), [[request.proofId, a.key]]);
    const [packet, context] = relay.mock.calls[0].arguments;
    assert.equal(context.sender, b.key);
    assert.deepEqual(packet, owner.mock.calls.at(-1).arguments[0]);
    const forwarded = Buffer.from(await challenges.at(-1));
    assert.deepEqual(forwarded, Buffer.from(codec.canonical(packet)));
    // B relays C's bytes untouched: A decodes exactly what C sent.
    const decoded = reads.mock.calls.filter(call => call.result === packet);
    assert.equal(decoded.length, 1);
    assert.deepEqual(Buffer.from(decoded[0].arguments[1]), forwarded);
    assert.equal(verified.mock.callCount(), 1); // Only select needed mutual.
    for (const m of [b, c]) noDispatch(m);

    // Exercise A directly over the same authenticated transport, even past C's replay cache.
    const { record, name, search } = codec.acceptAddress(request, a.id);
    const accept = (value, sender = b) => sender.crossing.openStream({ owner: a.id }, record, name,
      { method: 'POST', suffix: '', search, headers: { 'content-type': 'application/json' },
        body: new Response(codec.canonical(value)).body, signal: new AbortController().signal });
    await assert.rejects(accept(packet), { code: 'replay' });
    const flip = sig => (sig[0] === '0' ? '1' : '0') + sig.slice(1);
    for (const change of [{ sig: flip(packet.owner.sig) }, { dCert: c.cert }, { d: c.key }]) {
      await assert.rejects(accept({ ...packet, owner: { ...packet.owner, ...change } }), { code: 'not_found' });
      assert.ok(relay.mock.calls.at(-1).error);
    }
    const other = await machine(t, '5', null, b.root, { native: true, start: (await isolatedLoader({ host: {} })).start,
      space: providerSpace });
    Object.assign(discovery, membership(() => other));
    await until(async () => {
      await a.service.recordDirectoryHost.follow();
      return a.service.callKernelHost.delegationKeyOf(other.id) === other.key;
    }, 'other member');
    await assert.rejects(accept(packet, other), { code: 'not_found' });
    assert.equal(relay.mock.calls.at(-1).arguments[1].sender, other.key);
    assert.equal(relay.mock.calls.at(-1).error.message, 'binding');
    Object.assign(discovery, membership(() => b));
    // From D all of these read alike, unconfirmed; only A tells them apart: a blocked person or a closed round is refused
    // before its proof is spent, a request with nothing open for it after.
    const judged = async spends => {
      const before = relay.mock.callCount(), consumed = spent.mock.callCount();
      const response = await send(make());
      assert.deepEqual([response.status, (await response.json()).error], [409, 'unconfirmed']);
      assert.equal(relay.mock.callCount(), before + 1);
      assert.equal(relay.mock.calls.at(-1).error, undefined);
      assert.equal(spent.mock.callCount(), consumed + spends);
    };
    a.friends.block(d.key);
    await judged(0);
    a.friends.unblock(d.key);
    await judged(1);
    round.closed = true;
    await judged(0);
    return;
  }
  await ordinaryRecord(c, 'selected');
  assert.equal(open.mock.callCount(), 2);
  const old = original(c);
  await until(() => c.friends.directory.follows().some(row => row.node === c.channel
    && row.ready && !row.snapshotting && row.state === 'following'), 'C following after ordinary record');
  const watching = await heldCandidate(c, 'outgoing');
  await b.source.cancel();
  await until(() => stored(b, b.key, c.key).version > old.record.version, 'B cancelled');
  withdrawal(b, old.record.version);
  await until(() => !original(c), 'B address withdrawn');
  await watching.rejectLate();
  assert.equal(verifyRecord(old.record).ok, true);
  assert.deepEqual(b.service.protocols.list(KIND), [b.record]);
  assert.ok(b.live().current());
  await assert.rejects(c.check(old));
  await refuse(route());
  for (const m of [c, b]) {
    const bound = m.friends.list().filter(row => row.bound);
    assert.deepEqual(bound.map(row => [row.node, row.author, row.machine]), [[m.channel, m.peer.root.author, m.peer.key]]);
    assert.equal(await m.probe('round', m.pair()), firstC.roundId);
    await ordinaryRecord(m, 'withdrawn');
  }
  assert.ok(!firstC.signal.aborted && !firstB.signal.aborted);
  await assert.rejects(c.check(old));
  assert.equal(open.mock.callCount(), 2);
  await handoff(b);
  assert.ok((await candidate(c)).version > old.record.version);
  await assert.rejects(c.check(old));

  // Hold C's received proof or B's HTTP completion without touching the one-shot discovery context.
  const path = streamPath(b.record, 'incoming-discovery');
  const reached = Promise.withResolvers(), release = Promise.withResolvers(), late = Promise.withResolvers();
  if (linked === 'C') {
    t.mock.method(c.service.packagedAccess.wire, 'decode', (type, raw) => {
      const result = codec.decode(type, raw);
      if (type === 'GatewayProof' && result.role === 'mutual') late.resolve(result);
      return result;
    });
    open.mock.mockImplementationOnce(async (...args) => {
      const response = await capture(...args);
      reached.resolve({ bytes: Buffer.from(await response.clone().arrayBuffer()), signal: args[3].signal });
      await release.promise;
      return response;
    });
  } else {
    const pause = (req, res) => {
      if (req.method !== 'POST' || req.url !== path) return;
      b.entry.off('request', pause);
      const end = res.end.bind(res);
      res.end = bytes => {
        res.end = end;
        if (res.statusCode !== 200) return end(bytes);
        reached.resolve({ bytes, res });
        return res;
      };
    };
    b.entry.prependListener('request', pause);
    t.after(() => b.entry.off('request', pause));
  }
  const pending = route(), response = refuse(pending);
  const { bytes, signal, res } = await Promise.race([reached.promise, response.then(() => assert.fail('no signed reply'))]);
  const proof = codec.decode('GatewayProof', bytes);
  const [query] = received.mock.calls.at(-1).arguments;
  await binding(c, 'outgoing', true, snapshot => {
    codec.checkMutualProof(proof, query, snapshot, { profile: vectors.profile, current: true, direction: 'outgoing',
      endpoint: c.node, root: c.root.author, key: c.key, serviceID: c.service.serviceID, recordId: c.record.id,
      peer: snapshot.peer, peerRecordId: snapshot.candidate, round: { state: 'active', roundId: firstC.roundId },
      requestHash: codec.digest(pending), pending: codec.digest(query) }, Date.now());
  });
  if (linked === 'C') assert.equal(signal.aborted, false);
  else assert.ok(!res.destroyed && !res.writableFinished);
  const [local, remote, here, there] = linked === 'C' ? [c, b, firstC, firstB] : [b, c, firstB, firstC];
  // Hold the real upgrade, leaving directory and selection HTTP live.
  const gate = local.graphGate = { reached: Promise.withResolvers(), release: Promise.withResolvers() };
  const close = { lane: 'close', record: signRecord({ kind: 'coda/friend-close', author: local.root.author,
    id: remote.root.author + '/' + here.roundId, version: 1, body: { roundId: here.roundId } }, local.root.privateKey) };
  await local.push(close);
  await here.ended;
  if (linked === 'C') assert.ok(signal.aborted);
  else {
    await response;
    await assert.rejects(open.mock.calls[2].result);
    assert.ok(res.destroyed && !res.writableFinished);
  }
  assert.equal(await observeRound(local), null);
  await gate.reached.promise;
  assert.equal(there.signal.aborted, false);
  assert.equal(await remote.current(), there.roundId);
  assert.equal(await remote.fact(close.record.sig), null);
  delete local.graphGate;
  gate.release.resolve();
  await there.ended;
  assert.deepEqual(await remote.fact(close.record.sig), close);
  assert.equal(await observeRound(remote), null);
  await until(() => !original(c) && !original(b), 'both withdrawals after close');
  assert.deepEqual(await Promise.all([c.source.finish(), b.source.finish()]), [undefined, undefined]);
  await align(2);
  const nextC = await observeRound(c), nextB = await observeRound(b);
  assert.notEqual(nextC.roundId, firstC.roundId);
  assert.equal(nextC.roundId, nextB.roundId);
  assert.ok(firstC.signal.aborted && firstB.signal.aborted);
  if (linked === 'C') {
    assert.ok(signal.aborted);
    release.resolve();
    assert.deepEqual(await late.promise, proof);
    await response;
  } else assert.ok(res.destroyed && !res.writableFinished);
  assert.equal(verified.mock.callCount(), 1);
  await refuse(route(firstC.roundId));
  assert.equal(open.mock.callCount(), 3);
  const fresh = route(nextC.roundId);
  await select(fresh);

  assert.deepEqual(b.entered.filter(item => item.includes('/streams/')), Array(4).fill('POST ' + path));
  assert.equal(open.mock.callCount(), 4);
  assert.equal(c.open.mock.callCount(), 4);
  assert.equal(b.open.mock.callCount(), 0);
  const requests = [missingB, first, pending, fresh], nonces = new Set();
  for (const [i, call] of open.mock.calls.entries()) {
    const [peer, target, name, options] = call.arguments;
    assert.deepEqual([peer.channel, peer.machine, target, name, options.headers],
      [c.channel, b.key, { kind: KIND, id: b.record.id }, 'incoming-discovery', { 'content-type': 'application/json' }]);
    const query = codec.decode('MutualQuery', Buffer.from(await challenges[i]));
    assert.deepEqual(Object.keys(query).sort(), Object.keys(vectors.selection.query).sort());
    assert.equal(query.requestHash, codec.digest(requests[i]));
    assert.notEqual(query.nonce, requests[i].nonce);
    assert.deepEqual([query.sender, query.senderRecordId, query.audience, query.recordId, query.roundId],
      [c.service.serviceID, c.record.id, b.key, b.record.id, requests[i].roundId]);
    nonces.add(query.nonce);
  }
  assert.equal(nonces.size, 4);
  if (split) {
    // Pause only after the original Selected has crossed HTTP. Reconnect before releasing it.
    const held = Promise.withResolvers(), resume = Promise.withResolvers();
    const stale = route(), prior = accepted.mock.callCount();
    hops.mock.mockImplementationOnce(async (...args) => {
      const reply = await cross(...args);
      held.resolve({ bytes: Buffer.from(await reply.clone().arrayBuffer()), signal: args[3].signal });
      await resume.promise;
      return reply;
    }, hops.mock.callCount() + 1);
    const refused = refuse(stale);
    const paused = await Promise.race([held.promise, refused.then(() => assert.fail('no selection to hold'))]);
    codec.checkSelected(codec.decode('Selected', paused.bytes), stale, Date.now());
    assert.equal(paused.signal.aborted, false);
    c.online = false;
    connection.abort();
    assert.ok(paused.signal.aborted);
    connection = new AbortController();
    c.online = true;
    resume.resolve();
    await refused;
    await refuse(stale);
    assert.equal(accepted.mock.callCount(), prior);
    await select(route());
    assert.equal(d.open.mock.callCount(), 0);
    assert.equal(native.location.pendingCount(d.friends), 0);

    // A locate is R's question to P: B checks its arrival and passes it on unchanged to each holder of its space it can
    // ask, spending no proof of its own and signing nothing. This space has none, so B gathers nothing; the worker and
    // the ledger take no part.
    const iat = Date.now();
    const locate = { ...vectors.locate, r: d.root.author, p: b.root.author, d: d.key, c: c.key, b: b.key,
      audience: b.root.author, roundId: c.roundId, requestId: randomUUID(), proofId: randomBytes(16).toString('hex'), iat, exp: iat + 30000 };
    locate.sig = sign(null, codec.signingBytes('Request', locate), d.root.privateKey).toString('hex');
    const before = open.mock.callCount(), checks = verified.mock.callCount(), start = hops.mock.callCount();
    const checked = t.mock.method(d.service.packagedAccess.wire, 'checkRequest');
    const incomingRequest = t.mock.method(b.service.packagedAccess.wire, 'checkIncoming');
    const arrival = t.mock.method(b.service.packagedAccess.wire, 'checkArrival');
    const spent = t.mock.method(b.service.actionContexts, 'consumeDiscovery');
    const answer = t.mock.method(d.service.packagedAccess.wire, 'checkReply');
    const gathering = t.mock.method(d.service.packagedAccess.wire, 'checkGathered');
    const reply = await signedPost(d, streamPath({ kind: records.host.name, id: d.id }, 'start-discovery'), codec.canonical(locate));
    assert.equal(reply.status, 200);
    const gathered = codec.decode('Gathered', Buffer.from(await reply.arrayBuffer()));
    assert.deepEqual(gathered, { v: 1, profile: DISCOVERY, located: [] });
    codec.checkGathered(gathered, locate, Date.now());
    assert.equal(gathering.mock.callCount(), 1);
    assert.ifError(gathering.mock.calls[0].error);
    assert.equal(arrival.mock.callCount(), 1);
    assert.ifError(arrival.mock.calls[0].error);
    assert.deepEqual(spent.mock.calls, []);
    arrival.mock.restore();
    spent.mock.restore();
    assert.deepEqual(hops.mock.calls.slice(start).map(call => call.arguments[2]), ['select', 'forward-discovery']);
    assert.deepEqual(checked.mock.calls.at(-1).arguments[0], locate);
    const [packet, name, expected] = owner.mock.calls.at(-1).arguments;
    assert.equal(name, 'forward-discovery');
    codec.checkForward(packet, name, expected, Date.now());
    assert.deepEqual(packet.request, locate);
    assert.equal(incomingRequest.mock.callCount(), 0);
    incomingRequest.mock.restore();
    assert.equal(answer.mock.callCount(), 0);
    assert.deepEqual(c.arrivals.at(-1), [streamPath(c.record, name), 'backend:' + d.id, undefined, undefined]);
    assert.equal(open.mock.callCount(), before + 1);
    assert.equal(verified.mock.callCount(), checks);
    assert.deepEqual(codec.decode('Forward', Buffer.from(await challenges.at(-1))), packet);
    assert.equal(receiver.location.pendingCount(c.friends), 0);
    assert.deepEqual(b.entered.filter(item => item.includes('/streams/')), Array(before + 1).fill('POST ' + path));
  }
  for (const m of machines) {
    noDispatch(m);
    m.unchanged();
    assert.ok(m.arrivals.every(([, , proof, auth]) => proof === undefined && auth === undefined));
  }
  // A signed bare Request on the very same live friend path is neither a mutual challenge nor a Forward: refused before any check.
  const iat = Date.now();
  const value = { ...vectors.discover, r: c.root.author, p: b.root.author, d: c.key, c: c.key, b: b.key,
    audience: generateIdentity().author, roundId: fresh.roundId, iat, exp: iat + 30000 };
  value.sig = sign(null, codec.signingBytes('Request', value), c.root.privateKey).toString('hex');
  const target = codec.acceptAddress(value, randomUUID());
  const body = codec.canonical(value), host = b.service.packagedAccess;
  const decode = t.mock.method(host.wire, 'decodeMutualQuery');
  const source = t.mock.method(b.friends, 'delegationSource');
  const reads = t.mock.method(host.wire, 'decodeStream');
  const incoming = t.mock.method(host.wire, 'checkIncoming');
  await binding(c, 'outgoing', true, async ({ peer }, signal) => {
    codec.checkIncoming(value, 'incoming-discovery', { ...value, friend: inbound(b) }, Date.now());
    await assert.rejects(dial(peer, { kind: KIND, id: b.record.id }, 'incoming-discovery', {
      method: 'POST', suffix: '', search: '', headers: { 'content-type': 'application/json' },
      body: new Response(body).body, signal,
    }), { code: 'not_found' });
  });
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(reads.mock.calls[0].arguments[1], Buffer.from(body));
  assert.deepEqual(reads.mock.calls[0].result, value);
  assert.equal(incoming.mock.callCount(), 0);
  assert.equal(decode.mock.callCount(), 0);
  assert.equal(source.mock.callCount(), 0);
  assert.equal(b.open.mock.callCount(), 0);
  const entrance = t.mock.method(b.service.providers.pluginHost, 'answerStream');
  assert.equal(await b.probe('ordinary', { ...target, body, delegateFriend: target.record.id }), 'forbidden');
  assert.equal(entrance.mock.callCount(), 0);
  assert.equal(await b.probe('ordinary', { ...target, body }), 'not_found');
  assert.equal(entrance.mock.callCount(), 1);
  for (const m of machines) noDispatch(m);
}

// The production loader on every machine and the shipped friends worker on C, B and A: no stand-in for any host source.
// Only identities, the state node and the holder's packaged agent are fixtures.
const { start: production } = await backend('test/application.mjs');
const { agentRef } = await backend('test/agent-ref.mjs');
const holderPlugins = {
  runtime: { manifest: { engines: { coda: 48 }, contributes: { agents: [{ id: 'kit', displayName: 'Kit', command: 'exit 1',
    icon: { light: 'icon.pdf' }, packaged: true, modes: { manual: 'default', auto: null, full: 'auto', default: 'manual' } }] } },
  files: { 'icon.pdf': '%PDF-1.4\n%%EOF\n' } },
  reader: { manifest: { contributes: { packagedAgents: [{ id: 'ask', displayName: '阅读助手', description: '只读', agents: ['kit'], grants: [] }] } } },
};

// A session of the person's under the row on A: in the original directory, of the packaged agent, its items as A's store keeps them.
// What the friend reads of it is the person's words and the agent's final answers, nothing of the tools; an answer counts once the
// turn it is of has ended (`turn`), and only as the answer channel.
function personSession(a, { projectId, rootPath, person }) {
  const { store } = a.service, at = Date.now(), threadId = randomUUID();
  const original = store.one("SELECT id FROM checkouts WHERE project_id = ? AND kind = 'original'", projectId)?.id ?? randomUUID();
  store.run(`INSERT OR IGNORE INTO checkouts(id, project_id, kind, path, state, created_at) VALUES (?, ?, 'original', ?, 'ready', ?)`,
    original, projectId, rootPath, at);
  store.tx(() => {
    store.run(`INSERT INTO threads(id, project_id, checkout_id, participant_id, title, creation_source, person, packaged, created_at, updated_at)
      VALUES (?, ?, ?, ?, '第一章', 'user', ?, 'reader/ask', ?, ?)`, threadId, projectId, original, threadId, person.author, at, at);
    store.run(`INSERT INTO participants(id, thread_id, agent, agent_ref, settings_json, created_at, binding_json) VALUES (?, ?, 'kit', ?, '{}', ?, '{}')`,
      threadId, threadId, agentRef(a.service, 'kit'), at);
  });
  const spoken = [];
  const say = (kind, text, data = {}, turn = null) => {
    store.run(`INSERT INTO items(id, thread_id, turn_id, kind, text, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(), threadId, turn, kind, text, JSON.stringify(data), Date.now(), Date.now());
    if (kind !== 'tool') spoken.push({ role: kind === 'user_message' ? 'user' : 'assistant', text });
  };
  const answered = (question, reply) => {
    say('user_message', question);
    const turn = randomUUID();
    store.run(`INSERT INTO turns(id, thread_id, participant_id, state, settings_json, created_at) VALUES (?, ?, ?, 'running', '{}', ?)`,
      turn, threadId, threadId, Date.now());
    say('tool', '读文件', { kind: 'read', status: 'completed' }, turn);
    say('agent_message', reply, { channel: 'answer' }, turn);
    store.run(`UPDATE turns SET state = 'ended', stop_reason = 'end_turn', ended_at = ? WHERE id = ?`, Date.now(), turn);
  };
  return { threadId, spoken, answered, store };
}

// The production loader on C, B (and D, A apart from them, with X: a second holder of P with a gateway of its own, bound to no machine of
// R and with nothing open for R), the gateways bound to each other, registered, the space replicated and the round aligned on every host.
async function holders(t, split, extra) {
  const rSpace = { name: 'r', members: [] }, pSpace = { name: 'p', members: [] };
  const c = await machine(t, '1', 'to-b', generateIdentity(), { start: production, space: rSpace });
  const b = await machine(t, '2', null, generateIdentity(), { start: production, space: pSpace, ...!split && { extra } });
  const d = split ? await machine(t, '3', null, c.root, { native: true, start: production, space: rSpace }) : c;
  const a = split ? await machine(t, '4', null, b.root, { start: production, space: pSpace, extra }) : b;
  // A second holder of P with a gateway of its own, bound to no machine of R and with nothing open for R.
  const x = split ? await machine(t, '5', null, b.root, { start: production, space: pSpace }) : null;
  const r = c.root, p = b.root, hostKind = records.host.name;
  for (const m of new Set([a, b, c, d])) {
    assert.equal(m.service.packagedAccess.profile, DISCOVERY);
    assert.equal(typeof m.service.packagedAccess.continuous, 'function');
  }
  await connect(c, b);
  await connect(b, c);
  b.binding = await c.read();
  c.binding = await b.read();
  await admit(b);
  await admit(c);
  for (const m of new Set([a, b, c, ...x ? [x] : []])) await m.register();
  if (split) {
    const hosts = b.service.protocols.types.get(hostKind).plural, gateways = b.service.protocols.types.get(KIND).plural;
    const replicated = (one, other, records) => until(async () => {
      for (const m of [one, other]) await m.service.recordDirectoryHost.follow();
      return one.service.callKernelHost.delegationKeyOf(other.id) === other.key && other.service.callKernelHost.delegationKeyOf(one.id) === one.key
        && records();
    }, 'space replicated');
    await replicated(d, c, () => d.service.directoryRecords.named(gateways, c.record.id).length);
    await replicated(a, b, () => a.service.directoryRecords.named(gateways, b.record.id).length
      && b.service.directoryRecords.named(hosts, a.id).length);
    await replicated(a, x, () => a.service.directoryRecords.named(gateways, x.record.id).length
      && x.service.directoryRecords.named(hosts, a.id).length);
    await replicated(b, x, () => b.service.directoryRecords.named(gateways, x.record.id).length
      && b.service.directoryRecords.named(hosts, x.id).length);
  }
  for (const m of [c, b]) await openGraph(m);
  await round(c, b);
  const hosts = new Set([a, b, c]).values().map(m => m.service.packagedAccess);
  // A has no channel to R: its round is the folded fact B replicated to it, re-verified by A's host.
  const facts = await until(() => {
    const round = a.service.packagedAccess.rounds.current(p.author, r.author);
    return round?.roundId === c.roundId && round;
  }, 'round at A');
  assert.equal(facts.roundId, c.roundId);
  // Each host takes its worker's rounds as a feed of its own, a snapshot at a time: wait for each to have this one.
  for (const host of hosts) {
    const [self, peer] = host === c.service.packagedAccess ? [r.author, p.author] : [p.author, r.author];
    await until(() => host.rounds.current(self, peer)?.roundId === c.roundId, 'the round at each host');
  }
  // Each gateway publishes its address to the other through its own registration.
  for (const m of [c, b]) await until(async () => (await m.candidates()).length === 1, 'address at ' + m.node);

  return { a, b, c, d, x, r, p, hostKind, facts };
}

for (const split of [true, false])
test('production loader and shipped workers: closed by default, one row enabled on A is located and discovered'
  + (split ? ', A≠B, D≠C' : ', A=B, D=C'), async t => {
  const { a, b, c, d, x, r, p, hostKind, facts } = await holders(t, split, holderPlugins);
  const nonce = () => randomBytes(16).toString('hex');
  const startPath = streamPath({ kind: hostKind, id: d.id }, 'start-discovery');
  // A locate is R's question to P; a discover names the one holder it asks.
  const request = (action, changes = {}) => {
    const iat = Date.now();
    const value = { ...vectors[action], r: r.author, p: p.author, roundId: c.roundId, d: d.key, c: c.key, b: b.key,
      audience: action === 'locate' ? p.author : a.key, requestId: randomUUID(), proofId: nonce(), iat, exp: iat + 30000, ...changes };
    value.sig = sign(null, codec.signingBytes('Request', value), r.privateKey).toString('hex');
    return value;
  };
  const send = async (value, owner = r) => {
    const response = await signedPost(d, startPath, codec.canonical(value), owner);
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  };
  // Every locate and discover that reaches A, over HTTP or handed over locally when A=B, is answered by A's ledger.
  const acceptDiscovery = a.service.accessGrants.acceptDiscovery;
  const acceptances = t.mock.method(a.service.accessGrants, 'acceptDiscovery');
  const accepted = () => acceptances.mock.callCount();
  // A only answers: it opens nothing toward any machine, for a hint, a renewal, a withdrawal or anything else.
  const fromA = [t.mock.method(a.crossing, 'openStream'), t.mock.method(a.friends, 'openStream')];
  const askedX = () => x ? x.entered.filter(line => line.includes('/streams/accept-discovery?requestHash=')).length : 0;
  const located = async (value = request('locate')) => {
    const before = accepted(), atX = askedX();
    const { status, bytes } = await send(value);
    assert.equal(status, 200, bytes.toString());
    const gathered = codec.decode('Gathered', bytes);
    codec.checkGathered(gathered, value, Date.now());
    // Each holder of P's space B can ask is asked, the one without anything for R too.
    assert.equal(accepted(), before + 1, 'A judged the locate');
    if (split) assert.equal(askedX(), atX + 1, 'X judged the locate');
    return gathered.located;
  };
  const unconfirmed = { v: 1, profile: DISCOVERY, error: 'unconfirmed', effects: 'none' };
  const blind = async () => {
    const before = accepted(), { status, bytes } = await send(request('discover'));
    assert.deepEqual([status, codec.decode('Failure', bytes)], [409, unconfirmed]);
    assert.equal(accepted(), before + 1, 'A judged the discover');
  };

  // Closed by default: no enabled row, nothing located, and a discover is judged by A and told unconfirmed.
  assert.deepEqual(await located(), []);
  await blind();

  // One row of A's own ledger, enabled through A's original management path with the facts A holds.
  const rootPath = join(a.service.root, randomUUID());
  mkdirSync(rootPath);
  const { id: projectId } = a.service.store.createProject({ name: 'reading', rootPath });
  const kitCatalog = { current: { model: 'model' }, models: [{ id: 'model' }], efforts: [{ id: 'high' }],
    options: [{ id: 'fast', type: 'boolean' }] };
  a.service.options.save('catalog:' + projectId + ':kit', kitCatalog);
  a.service.agentResources.sync();
  const json = async response => {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const invite = await json(await signedPost(a, '/v1/access/invites', JSON.stringify({ projectId, agentRef: agentRef(a.service, 'kit'),
    packaged: 'reader/ask', model: 'model', effort: 'high', options: { fast: true } }), p));
  const { grant } = await json(await signedPost(a, '/v1/access/claim', JSON.stringify({ token: invite.token }), r));
  const ledger = a.service.accessGrants, managePath = streamPath({ kind: hostKind, id: a.id }, 'manage');
  const manage = (enabled, owner = p) => signedPost(a, managePath, codec.canonical({ v: 1, profile: DISCOVERY, grantId: grant.id,
    expectedRevision: ledger.revision, enabled, ...enabled && { receiver: facts.receiver, provider: facts.provider } }), owner);
  assert.notEqual((await manage(true, r)).status, 200);
  assert.deepEqual(await located(), []);
  // A ledger write is substantive work: with A closed for a switch it is refused, nothing written.
  {
    const { activity } = a.service;
    if (!activity.snapshot().recovered) activity.markRecovered();
    const gate = activity.tryGateOrdinary({ idleMs: 0, expectedEpoch: activity.snapshot().activityEpoch });
    assert.equal(gate.ok, true);
    const revision = ledger.revision, closed = await manage(true);
    assert.notEqual(closed.status, 200);
    assert.equal(ledger.revision, revision);
    activity.reopen();
  }
  const opened = await json(await manage(true));
  assert.ok(opened.generation);
  // Located at once, from A's own answer: nothing was registered anywhere for it.
  const answers = await located();
  assert.equal(answers.length, 1);
  assert.deepEqual([answers[0].a, answers[0].aCert], [a.key, a.cert]);

  const discover = request('discover');
  const before = accepted();
  const found = await send(discover);
  assert.equal(found.status, 200, found.bytes.toString());
  const reply = codec.decode('Reply', found.bytes);
  codec.checkReply(reply, discover, Date.now());
  assert.equal(reply.audience, a.key);
  assert.deepEqual(reply.result.data.items.map(item => [item.grantId, item.generation, item.name]),
    [[grant.id, opened.generation, '阅读助手']]);
  assert.equal(accepted(), before + 1);

  // Use: the full profile over the same hops to the holder whose Located D holds, D=C and A=B as for four machines apart. A
  // answers from R's own sessions under this one row, signs every answer, refusals too; C and B hand it back as it came.
  const usePath = streamPath({ kind: hostKind, id: d.id }, 'start-use');
  const usage = command => request('discover', { profile: FULL,
    command: { grantId: grant.id, generation: opened.generation, body: {}, ...command } });
  const use = async (command, status = 200) => {
    const value = usage(command), response = await signedPost(d, usePath, codec.canonical(value), r);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, status, bytes.toString());
    if (status !== 200) return codec.decode('Failure', bytes);
    const reply = codec.decode('Reply', bytes);
    codec.checkReply(reply, value, Date.now());
    assert.deepEqual([reply.profile, reply.audience, reply.generation], [FULL, a.key, opened.generation]);
    return reply.result;
  };
  let reading;
  if (useHost) {
    const { threadId, spoken, answered, store } = personSession(a, { projectId, rootPath, person: r });
    answered('这一段讲什么', '讲的是开端');
    assert.deepEqual(await use({ action: 'list', cursor: null }),
      { action: 'list', data: { cursor: null, threads: [{ threadId, title: '第一章' }] } });
    const page = await use({ action: 'open', threadId });
    assert.deepEqual(page.data.messages, spoken);
    // The holder plugins here register no view with transact: no friend sidebar to offer, before ③ or after.
    assert.deepEqual(page.data.views, []);
    const idle = await use({ action: 'refresh', threadId, cursor: page.data.cursor, waitMs: 0 });
    assert.deepEqual(idle.data.messages, []);
    answered('下一段呢', '讲转折');
    const next = await use({ action: 'refresh', threadId, cursor: idle.data.cursor, waitMs: 0 });
    assert.deepEqual(next.data.messages, spoken.slice(-2));
    // Writes are refused after every check, signed, and nothing is written; a sidebar action too until ③.
    for (const command of [{ action: 'create', body: { text: '新会话' } }, { action: 'send', threadId, body: { text: '续一句' } },
      ...sidebarHost ? [] : [{ action: 'view-open', threadId, viewId: 'restricted' }]]) {
      assert.deepEqual(await use(command), { error: 'unsupported' }, command.action);
    }
    assert.deepEqual(store.all('SELECT text FROM items WHERE thread_id = ? AND kind = ?', threadId, 'user_message').map(row => row.text),
      ['这一段讲什么', '下一段呢']);
    reading = { threadId, cursor: next.data.cursor };
  } else {
    // A host before the use stream: every entrance refuses use, as it did.
    assert.notEqual((await signedPost(d, usePath, codec.canonical(usage({ action: 'list', cursor: null })), r)).status, 200);
  }

  // X, a second holder of P with nothing for R, is asked every locate and appears in none: nothing of it reaches D. A discover
  // naming X is unconfirmed, as for any holder that signs nothing. A locate and a discover naming X as B are refused before
  // anything of them reaches X.
  if (split) {
    const spent = t.mock.method(x.service.actionContexts, 'consumeDiscovery'), atX = askedX();
    const named = await send(request('discover', { audience: x.key }));
    assert.deepEqual([named.status, codec.decode('Failure', named.bytes)], [409, unconfirmed]);
    assert.equal(askedX(), atX + 1);
    assert.ok(!named.bytes.includes(x.key.slice(8)));
    const entered = x.entered.length, asked = accepted(), counted = spent.mock.callCount();
    assert.notEqual((await send(request('locate', { b: x.key }))).status, 200, 'locate');
    assert.notEqual((await send(request('discover', { b: x.key }))).status, 200, 'discover');
    assert.deepEqual(x.entered.slice(entered).filter(line => line.includes('/streams/')), []);
    assert.deepEqual([spent.mock.callCount(), accepted()], [counted, asked]);
    spent.mock.restore();
  }

  // A locate B is still relaying holds B's drain: a switch closed meanwhile waits until its answer is written. A new exchange
  // while B is closed is refused before anything of it is relayed.
  {
    const { activity } = b.service;
    if (!activity.snapshot().recovered) activity.markRecovered();
    const reached = Promise.withResolvers(), held = Promise.withResolvers();
    acceptances.mock.mockImplementationOnce(async (...args) => {
      reached.resolve();
      await held.promise;
      return acceptDiscovery.apply(a.service.accessGrants, args);
    }, accepted());
    const pending = send(request('locate'));
    await reached.promise;
    const gate = activity.tryGateOrdinary({ idleMs: 0, expectedEpoch: activity.snapshot().activityEpoch });
    assert.equal(gate.ok, true);
    const waiting = await activity.waitDrained({ timeoutMs: 300, clock: b.service.clock });
    console.log('B drain while a locate is relayed', JSON.stringify(waiting));
    assert.equal(waiting.ok, false);
    const asked = accepted();
    assert.notEqual((await send(request('locate'))).status, 200);
    assert.equal(accepted(), asked, 'refused before anything was relayed');
    held.resolve();
    const answered = await pending;
    assert.equal(answered.status, 200, answered.bytes.toString());
    assert.equal(codec.decode('Gathered', answered.bytes).located.length, 1);
    assert.deepEqual(await activity.waitDrained({ timeoutMs: 5000, clock: b.service.clock }), { ok: true });
    assert.deepEqual(activity.stillClear(gate.epoch), { ok: true });
    activity.reopen();
    assert.equal((await located()).length, 1);
  }

  // An abnormal exit of A's plugin host leaves its gateway record behind; nothing of the ledger or any record is changed.
  // A's rounds end with its worker: nothing of A is located meanwhile. The next generation clears that record and registers
  // anew, the round comes back, and A answers for the enabled row again, nothing having been offered anywhere.
  const revision = ledger.revision, { pluginHost } = a.service.views;
  const exited = new Promise(resolve => pluginHost.child.once('exit', resolve));
  pluginHost.child.kill('SIGKILL');
  await exited;
  if (split) await until(async () => (await located()).length === 0, "nothing located while A's worker is down");
  await a.probe('read', { kind });
  await until(async () => {
    const value = request('locate'), { status, bytes } = await send(value);
    return status === 200 && codec.decode('Gathered', bytes).located.length === 1;
  }, 'located again after A restarted');
  assert.equal((await located()).length, 1);
  assert.equal(ledger.revision, revision);
  assert.equal(a.service.protocols.list(KIND).length, 1);

  // Each proof once: a replay is refused before A is asked again.
  const locate = request('locate');
  assert.equal((await located(locate)).length, 1);
  const judged = accepted();
  assert.notEqual((await send(locate)).status, 200);
  assert.notEqual((await send(discover)).status, 200);
  assert.equal(accepted(), judged);
  // Another root on D's entrance, or a request R did not sign, is refused at D.
  assert.notEqual((await send(request('locate'), generateIdentity())).status, 200);
  assert.notEqual((await send({ ...request('locate'), sig: '0'.repeat(128) })).status, 200);
  // Before the use stream the use profile stays closed on every entrance.
  if (!useHost) for (const m of new Set([a, b, c, d])) assert.equal(typeof m.service.packagedAccess['start-use'], 'undefined');

  // The locked model gone from the agent's catalog for a while: the row stays enabled and the ledger as it was, A answers
  // nothing for it meanwhile, and answers again as the model is back, nothing else happening.
  {
    const revision = ledger.revision;
    a.service.options.save('catalog:' + projectId + ':kit', { ...kitCatalog, current: { model: 'other' }, models: [{ id: 'other' }] });
    a.service.agentResources.sync();
    assert.deepEqual(await located(), []);
    await blind();
    a.service.options.save('catalog:' + projectId + ':kit', kitCatalog);
    a.service.agentResources.sync();
    assert.equal((await located()).length, 1);
    assert.equal(ledger.revision, revision);
  }

  // Closing the row: nothing is located, a discover is unconfirmed, and the friend's next refresh of the open session is refused,
  // signed, by A: the Mac masks what it showed.
  await json(await manage(false));
  assert.deepEqual(await located(), []);
  await blind();
  if (useHost) assert.deepEqual(await use({ action: 'refresh', ...reading, waitMs: 0 }), { error: 'forbidden' });
  for (const opening of fromA) assert.equal(opening.mock.callCount(), 0, 'A opened a stream');
});

// The friend's sidebar over the open session (③, API Level 92). The packaged agent's own plugin is bound to a branch of a repository on
// A and runs in its registered baseline worker: a side panel for guests (`side`, shown beside a session) and the friend's view
// (`restricted`, shown nowhere by the manifest) registered with `transact`. The friend reaches it over the same four hops as the session;
// the person scanned in on A sees the side panel alone.
const { manifest: pluginManifest, repository } = await backend('test/plugin-repository.mjs');
const sha = text => createHash('sha256').update(text).digest('hex');
const PAGE_CSS = 'p { color: red; }\n', PAGE_JS = `import 'coda-view://view/${sha(PAGE_CSS)}';\n`;
const PAGE_HTML = `<script type="module" src="coda-view://view/${sha(PAGE_JS)}"></script>\n`, UNUSED = 'export const unused = 1;\n';
const READER = `
import { appendFileSync } from 'node:fs';
export function activate(coda) {
  const log = name => appendFileSync(coda.plugin.state + '/' + name, 'x');
  coda.views.register('side', { open() { log('side-opened'); } });
  coda.views.register('restricted', { open() { log('restricted-opened'); }, transact(input, scope) {
    if (input.action !== 'messages') return { error: 'unsupported' };
    log('reads');
    return { action: 'messages', data: { cursor: 'next', items: [{ objectId: 'q1', version: 1, text: '第一题', allowed: scope.operations.slice() }] } };
  } });
}`;
// The question as the host bounds it: from Level 93 both operations, none before.
const QUESTION = { action: 'messages', data: { cursor: 'next', items: [{ objectId: 'q1', version: 1, text: '第一题',
  allowed: submitHost ? ['draft', 'submit'] : [] }] } };

// A holder A whose packaged agent's plugin `reader` (its module `module`) is bound to a branch of a repository on A and runs in its
// registered baseline worker, one row of R's enabled through A's management path, R's session under it, and R's use requests sent at D
// (or C) and carried over C and B as they are. `w.generation` is the row's entry as last enabled.
async function readerWorld(t, split, module) {
  const { a, b, c, d, r, p, hostKind, facts } = await holders(t, split, { runtime: holderPlugins.runtime });
  const repo = await repository(t);
  await repo.commit({
    'reader/package.json': pluginManifest('reader', { packagedAgents: holderPlugins.reader.manifest.contributes.packagedAgents,
      views: [{ id: 'side', title: '标注', entry: 'view/index.html', in: ['side'] }, { id: 'restricted', title: '我的标注', entry: 'restricted/index.html' }] },
    { main: 'main.mjs' }),
    'reader/main.mjs': module, 'reader/view/index.html': '<p>side</p>\n', 'reader/restricted/index.html': PAGE_HTML,
    'reader/restricted/app.js': PAGE_JS, 'reader/restricted/app.css': PAGE_CSS, 'reader/restricted/unused.js': UNUSED,
  });
  await a.service.plugins.install('reader', { source: { kind: 'local', root: realpathSync(repo.dir), path: 'reader', ref: 'refs/heads/main' } });

  // One row, enabled through A's management path, and the person's session under it.
  const rootPath = join(a.service.root, randomUUID());
  mkdirSync(rootPath);
  const { id: projectId } = a.service.store.createProject({ name: 'reading', rootPath });
  a.service.options.save('catalog:' + projectId + ':kit', { current: { model: 'model' }, models: [{ id: 'model' }], efforts: [{ id: 'high' }],
    options: [{ id: 'fast', type: 'boolean' }] });
  a.service.agentResources.sync();
  const json = async response => {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const invite = await json(await signedPost(a, '/v1/access/invites', JSON.stringify({ projectId, agentRef: agentRef(a.service, 'kit'),
    packaged: 'reader/ask', model: 'model', effort: 'high', options: { fast: true } }), p));
  const { grant } = await json(await signedPost(a, '/v1/access/claim', JSON.stringify({ token: invite.token }), r));
  const ledger = a.service.accessGrants, managePath = streamPath({ kind: hostKind, id: a.id }, 'manage');
  const manage = enabled => signedPost(a, managePath, codec.canonical({ v: 1, profile: DISCOVERY, grantId: grant.id,
    expectedRevision: ledger.revision, enabled, ...enabled && { receiver: facts.receiver, provider: facts.provider } }), p);
  const w = { generation: (await json(await manage(true))).generation };
  const { threadId, answered } = personSession(a, { projectId, rootPath, person: r });
  answered('这一段讲什么', '讲的是开端');

  // Use requests R signs for A, sent at D's entrance and carried over C and B as they are.
  // `from`: the device R sends it at (D, or C as a second device of R's); `requestId`: one taken again, for what the holder does with it.
  const post = async (command, { from = d, requestId = randomUUID() } = {}) => {
    const iat = Date.now();
    const value = { ...vectors.discover, profile: FULL, r: r.author, p: p.author, roundId: c.roundId, d: from.key, c: c.key, b: b.key,
      audience: a.key, requestId, proofId: randomBytes(16).toString('hex'), iat, exp: iat + 30000,
      command: { grantId: grant.id, generation: w.generation, body: {}, ...command } };
    value.sig = sign(null, codec.signingBytes('Request', value), r.privateKey).toString('hex');
    const response = await signedPost(from, streamPath({ kind: hostKind, id: from.id }, 'start-use'), codec.canonical(value), r);
    return { value, status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  };
  const use = async (command, options) => {
    const { value, status, bytes } = await post(command, options);
    assert.equal(status, 200, bytes.toString());
    const reply = codec.decode('Reply', bytes);
    codec.checkReply(reply, value, Date.now());
    assert.deepEqual([reply.profile, reply.audience, reply.generation], [FULL, a.key, w.generation]);
    return reply.result;
  };
  const state = a.service.plugins.stateDir('reader');
  const count = name => existsSync(join(state, name)) ? readFileSync(join(state, name)).length : 0;
  const { pluginHost } = a.service.views;
  const friendPages = () => [...pluginHost.instances.values()].filter(page => page.guest?.packagedView);
  const at = instanceId => ({ threadId, viewId: 'restricted', instanceId });
  const scan = view => signedPost(a, `/v1/plugins/reader/views/${view}/instances`, JSON.stringify({ context: { session: threadId } }), r);

  return Object.assign(w, { a, b, c, d, r, p, hostKind, facts, grant, ledger, manage, json, threadId, answered, post, use, state, count,
    pluginHost, friendPages, at, scan });
}

for (const split of [true, false])
test('production loader: the friend sidebar over the open session' + (split ? ', A≠B, D≠C' : ', A=B, D=C'),
  { skip: !sidebarHost && 'the archived host has no friend sidebar (API Level 92)' }, async t => {
  const w = await readerWorld(t, split, READER);
  const { a, r, grant, ledger, manage, json, threadId, post, use, count, pluginHost, friendPages, at, scan } = w;
  // Case 1: beside the session the friend is offered the one view that takes transactions; the guests' side panel is no friend's page.
  assert.deepEqual((await use({ action: 'open', threadId })).data.views, [{ viewId: 'restricted', title: '我的标注' }]);
  assert.deepEqual(await use({ action: 'view-open', threadId, viewId: 'side' }), { error: 'not_found' });
  // The same person scanned in on A is shown the side panel alone: the friend's view cannot be opened as a guest's.
  const scanned = await json(await scan('side'));
  assert.equal((await scan('restricted')).status, 403);

  // view-open → asset → messages → view-close: the entry and what it references by content, nothing else of the directory; the task with
  // nothing allowed; the page gone with view-close.
  const { instanceId, assets } = (await use({ action: 'view-open', threadId, viewId: 'restricted' })).data;
  assert.deepEqual(assets, [{ assetId: sha(PAGE_HTML), mime: 'text/html' }, { assetId: sha(PAGE_JS), mime: 'text/javascript' },
    { assetId: sha(PAGE_CSS), mime: 'text/css' }]);
  for (const [text, { assetId }] of [[PAGE_HTML, assets[0]], [PAGE_JS, assets[1]], [PAGE_CSS, assets[2]]]) {
    assert.equal(Buffer.from((await use({ action: 'asset', ...at(instanceId), assetId })).data.bytes, 'base64url').toString(), text);
  }
  assert.deepEqual(await use({ action: 'asset', ...at(instanceId), assetId: sha(UNUSED) }), { error: 'not_found' });
  // The friend's page is no page of the guest's: the ordinary instance routes refuse it, whoever holds its ID.
  const [page] = friendPages();
  assert.equal(friendPages().length, 1);
  assert.equal((await signedPost(a, `/v1/plugins/reader/instances/${page.id}/messages`, JSON.stringify({ message: 'hi' }), r)).status, 403);
  assert.deepEqual(await use({ action: 'messages', ...at(instanceId), cursor: null }), QUESTION);
  assert.deepEqual(await use({ action: 'view-close', ...at(instanceId) }), { action: 'view-close', data: {} });
  assert.deepEqual(friendPages(), []);
  for (const command of [{ action: 'messages', ...at(instanceId), cursor: null }, { action: 'asset', ...at(instanceId), assetId: assets[0].assetId }]) {
    assert.deepEqual(await use(command), { error: 'not_found' }, command.action);
  }
  // The plugin never opened the friend's page; it read the task once; the guest's side panel was opened, and stays.
  assert.deepEqual([count('restricted-opened'), count('reads'), count('side-opened')], [0, 1, 1]);
  assert.ok([...pluginHost.instances.values()].some(each => each.id === (scanned.instance?.id ?? scanned.instance) && !each.closed), 'scanned side panel');

  // The entry closed while the task is read: no answer is delivered, nor is the page left; entered again, the old page does not come back.
  const midway = (await use({ action: 'view-open', threadId, viewId: 'restricted' })).data.instanceId;
  const worker = a.service.views.workers.baseline('reader').host, readPackaged = worker.readPackaged;
  worker.readPackaged = async (...args) => {
    worker.readPackaged = readPackaged;
    const value = await readPackaged.apply(worker, args);
    ledger.closeFriendAccess(grant.id, ledger.revision, w.generation);
    return value;
  };
  const cut = await post({ action: 'messages', ...at(midway), cursor: null });
  assert.notEqual(cut.status, 200, 'an answer read under a closed entry was delivered');
  assert.deepEqual(codec.decode('Failure', cut.bytes), { v: 1, profile: FULL, error: 'unconfirmed', effects: 'none' });
  assert.deepEqual(friendPages(), []);
  assert.equal(count('reads'), 2);
  w.generation = (await json(await manage(true))).generation;
  assert.deepEqual(await use({ action: 'messages', ...at(midway), cursor: null }), { error: 'not_found' });

  // The owner closing the entry through management: the friend's next read is refused, signed, and the page is gone.
  const last = (await use({ action: 'view-open', threadId, viewId: 'restricted' })).data.instanceId;
  assert.deepEqual(await use({ action: 'messages', ...at(last), cursor: null }), QUESTION);
  await json(await manage(false));
  assert.deepEqual(friendPages(), []);
  assert.deepEqual(await use({ action: 'messages', ...at(last), cursor: null }), { error: 'forbidden' });
  assert.equal(count('restricted-opened'), 0);
});

// The friend submits one question over the open session (cut 4, API Level 93): the write goes over the same four hops as the read, the
// holder queues it against revocation and hands it to the plugin's `transact`, and a lookup reads what was written. The plugin keeps one
// question: what it wrote is keyed by the grant row, its generation and the request, with the host's fingerprint; a write takes the
// question's current version alone and an operation within the host's bound. Before Level 93 the holder signs a write `unsupported`.
const SUBMITTER = `
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
export function activate(coda) {
  const at = name => coda.plugin.state + '/' + name;
  const load = () => existsSync(at('store.json')) ? JSON.parse(readFileSync(at('store.json'), 'utf8')) : { version: 0, answer: null, receipts: {} };
  const save = store => { writeFileSync(at('store.tmp'), JSON.stringify(store)); renameSync(at('store.tmp'), at('store.json')); };
  coda.views.register('restricted', { transact(input, scope) {
    const store = load();
    if (input.action === 'messages') return { action: 'messages', data: { cursor: 'next',
      items: [{ objectId: 'q1', version: store.version, text: store.answer ?? '第一题', allowed: scope.operations.slice() }] } };
    if (input.action === 'receipt') {
      const kept = store.receipts[[scope.grant, scope.generation, input.originalId].join('/')];
      return kept && kept.fingerprint === input.fingerprint ? { action: 'receipt', data: { state: 'committed', version: kept.version } }
        : { action: 'receipt', data: { state: 'unknown' } };
    }
    if (input.action !== 'apply') return { error: 'unsupported' };
    appendFileSync(at('applies'), 'x');
    const key = [scope.grant, scope.generation, scope.requestId].join('/'), kept = store.receipts[key];
    if (kept) return kept.fingerprint === scope.fingerprint ? { action: 'apply', data: { state: 'committed', version: kept.version } } : { error: 'conflict' };
    if (input.objectId !== 'q1' || input.version !== store.version || !scope.operations.includes(input.operation)) return { error: 'conflict' };
    store.version += 1;
    store.answer = input.body.text;
    store.receipts[key] = { fingerprint: scope.fingerprint, version: store.version };
    save(store);
    appendFileSync(at('writes'), 'x');
    return { action: 'apply', data: { state: 'committed', version: store.version } };
  } });
}`;
const committedWrite = version => ({ action: 'apply', data: { state: 'committed', version } });
const foundWrite = version => ({ action: 'receipt', data: { state: 'committed', version } });
const unknownWrite = { action: 'receipt', data: { state: 'unknown' } };

for (const split of [true, false])
test('production loader: the friend submits one question over the open session' + (split ? ', A≠B, D≠C' : ', A=B, D=C'),
  { skip: !sidebarHost && 'the archived host has no friend sidebar (API Level 92)' }, async t => {
  const w = await readerWorld(t, split, SUBMITTER);
  const { a, b, c, d, threadId, post, use, count, at, manage, json } = w;
  const opened = async (from = d) => (await use({ action: 'view-open', threadId, viewId: 'restricted' }, { from })).data.instanceId;
  const read = async (instanceId, from = d) => (await use({ action: 'messages', ...at(instanceId), cursor: null }, { from })).data.items[0];
  const write = ({ instanceId, version, text = '是', operation = 'submit' }) => ({ action: 'apply', ...at(instanceId), operation, objectId: 'q1', version, body: { text } });
  const lookup = original => ({ action: 'receipt', originalId: original.requestId, fingerprint: codec.fingerprint(original) });
  let page = await opened();

  if (!submitHost) {
    // X7: a holder before Level 93 offers nothing to write and signs a write unsupported; nothing is written.
    assert.deepEqual(await read(page), { objectId: 'q1', version: 0, text: '第一题', allowed: [] });
    assert.deepEqual(await use(write({ instanceId: page, version: 0 })), { error: 'unsupported' });
    assert.equal(count('writes'), 0);
    return;
  }

  // X1: messages → apply → messages. The holder's bound reaches the page, the write goes in once, the version moves on.
  assert.deepEqual(await read(page), { objectId: 'q1', version: 0, text: '第一题', allowed: ['draft', 'submit'] });
  const first = await post(write({ instanceId: page, version: 0 }));
  assert.equal(first.status, 200, first.bytes.toString());
  const firstReply = codec.decode('Reply', first.bytes);
  codec.checkReply(firstReply, first.value, Date.now());
  assert.deepEqual(firstReply.result, committedWrite(1));
  assert.deepEqual(await read(page), { objectId: 'q1', version: 1, text: '是', allowed: ['draft', 'submit'] });
  assert.equal(count('writes'), 1);

  // X2: the holder's answer lost between B and C: no answer reaches D; a lookup under a new request ID finds the one write.
  c.cut = url => url.includes('/streams/incoming-use');
  const lost = await post(write({ instanceId: page, version: 1, text: '否' }));
  c.cut = null;
  assert.notEqual(lost.status, 200, 'an answer cut between B and C reached D');
  // No signed answer reaches D, and what D's host says of it is that it may have had effects. As things stand that is D's own host failing
  // the relay (`handler_error`, effects unknown, transport/record-streams.mjs), not a protocol Failure from C or B: the Mac reads either as
  // no trustworthy answer, keeps the write and only looks it up.
  assert.deepEqual(JSON.parse(lost.bytes), { error: { code: 'handler_error', message: '本机处理失败', effects: 'unknown' } },
    `a write that may have reached A is not none: ${lost.status} ${lost.bytes}`);
  assert.equal(count('writes'), 2);
  assert.deepEqual(await use(lookup(lost.value)), foundWrite(2));
  assert.equal(count('writes'), 2);

  // X3: a write held back at C never reaches B: a lookup says unknown, and nothing was written.
  const applies = count('applies');
  c.block = url => url.includes('/streams/incoming-use');
  const held = await post(write({ instanceId: page, version: 2, text: '截住' }));
  c.block = null;
  assert.notEqual(held.status, 200);
  assert.deepEqual(await use(lookup(held.value)), unknownWrite);
  assert.deepEqual([count('applies'), count('writes')], [applies, 2]);

  // X4: the same request ID again from a page opened anew: the holder answers the original commit, and writes nothing new.
  await use({ action: 'view-close', ...at(page) });
  page = await opened();
  assert.deepEqual(await use(write({ instanceId: page, version: 0 }), { requestId: first.value.requestId }), committedWrite(1));
  assert.equal(count('writes'), 2);

  // X5: two devices of R's on the same version, one after the other: one committed, one conflict.
  if (split) {
    const other = await opened(c);
    const version = (await read(page)).version;
    assert.deepEqual(await use(write({ instanceId: page, version, text: 'D' })), committedWrite(version + 1));
    assert.deepEqual(await use(write({ instanceId: other, version, text: 'C' }), { from: c }), { error: 'conflict' });
    assert.equal(count('writes'), 3);
  }

  // X6: the entry closed at A before the write: refused, signed, and nothing written.
  const written = count('writes'), version = (await read(page)).version;
  await json(await manage(false));
  assert.deepEqual(await use(write({ instanceId: page, version, text: '撤权后' })), { error: 'forbidden' });
  assert.equal(count('writes'), written);

  // X8: with B offline, the owner revokes at A; once B is back, a lookup of a committed write is refused, signed.
  w.generation = (await json(await manage(true))).generation;
  page = await opened();
  const kept = await post(write({ instanceId: page, version, text: '撤权前' }));
  assert.deepEqual(codec.decode('Reply', kept.bytes).result, committedWrite(version + 1));
  b.online = false;
  await json(await manage(false));
  b.online = true;
  assert.deepEqual(await use(lookup(kept.value)), { error: 'forbidden' });
  assert.equal(count('writes'), written + 1);
});

// A holder with no friends installed (the pilot requires it on A): its owner's enabling of a row is refused, told why, only
// to that owner; the ledger is not written and nothing goes anywhere.
test('production loader: a holder without friends refuses to enable a row, saying why, nothing written or sent', async t => {
  const a = await machine(t, '4', null, generateIdentity(), { native: true, start: production, space: { name: 'p', members: [] },
    extra: holderPlugins });
  const p = a.root, r = generateIdentity(), hostKind = records.host.name;
  assert.equal(a.service.plugins.installedRows().has('friends'), false);
  const rootPath = join(a.service.root, randomUUID());
  mkdirSync(rootPath);
  const { id: projectId } = a.service.store.createProject({ name: 'reading', rootPath });
  a.service.options.save('catalog:' + projectId + ':kit', { current: { model: 'model' }, models: [{ id: 'model' }],
    efforts: [{ id: 'high' }], options: [{ id: 'fast', type: 'boolean' }] });
  a.service.agentResources.sync();
  const json = async response => {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const invite = await json(await signedPost(a, '/v1/access/invites', JSON.stringify({ projectId, agentRef: agentRef(a.service, 'kit'),
    packaged: 'reader/ask', model: 'model', effort: 'high', options: { fast: true } }), p));
  const { grant } = await json(await signedPost(a, '/v1/access/claim', JSON.stringify({ token: invite.token }), r));
  const roundId = randomBytes(16).toString('hex');
  const claim = (who, peer, role) => signRecord({ kind: 'coda/friend-claim', author: who.author, id: peer.author, version: 1,
    body: { role, roundId } }, who.privateKey);
  const ledger = a.service.accessGrants, revision = ledger.revision;
  const opened = t.mock.method(a.crossing, 'openStream');
  const response = await signedPost(a, streamPath({ kind: hostKind, id: a.id }, 'manage'), codec.canonical({ v: 1, profile: DISCOVERY,
    grantId: grant.id, expectedRevision: revision, enabled: true, receiver: claim(r, p, 'init'), provider: claim(p, r, 'accept') }), p);
  const text = await response.text();
  assert.equal(response.status, 403, text);
  const { error } = JSON.parse(text);
  assert.deepEqual([error.code, error.message, error.effects], ['forbidden', '本机未安装 friends，暂时无法开启好友封装授权', 'none']);
  assert.equal(ledger.revision, revision);
  assert.equal(ledger.list().grants.find(row => row.id === grant.id)?.friendAccess ?? null, null);
  assert.equal(opened.mock.callCount(), 0);
});

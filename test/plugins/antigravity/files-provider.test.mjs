// The adapter as a Layer mount's provider (agent/files-provider.mjs), driven here as the Layer drives it (agent-layer
// research/provider/README.md, protocol 1), against the project machine's file callbacks (fake-project-files.mjs).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { filesProvider } from '../../../plugins/antigravity/agent/files-provider.mjs';
import { openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { FILES_SERVER, fakeProject, forwardTo } from './fake-project-files.mjs';

const MiB = 1024 * 1024;

function frame(header, data = Buffer.alloc(0)) {
  const head = Buffer.from(JSON.stringify(header));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  return Buffer.concat([length, head, size, data]);
}

// The Layer's end of the connection: `ask` sends a request (and continuation frames) and resolves with its answer.
async function layerSide(t, project, forward = forwardTo(project.url)) {
  const dir = await mkdtemp('/tmp/agy-fp-');
  const provider = await filesProvider(join(dir, 'p'), FILES_SERVER, forward);
  const socket = connect(provider.path);
  await once(socket, 'connect');
  t.after(async () => { socket.destroy(); provider.close(); await rm(dir, { recursive: true, force: true }); });
  const waiting = new Map(), answered = [];
  let buffered = Buffer.alloc(0), next = 0;
  socket.on('data', chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      if (buffered.length < 4) return;
      const head = buffered.readUInt32BE(0);
      if (buffered.length < 8 + head) return;
      const size = buffered.readUInt32BE(4 + head);
      if (buffered.length < 8 + head + size) return;
      const header = JSON.parse(buffered.subarray(4, 4 + head));
      const data = Buffer.from(buffered.subarray(8 + head, 8 + head + size));
      buffered = buffered.subarray(8 + head + size);
      answered.push(header.id);
      waiting.get(header.id)?.resolve({ header, data });
    }
  });
  const ask = (request, data, more = []) => {
    const id = request.id ?? ++next;
    const answer = Promise.withResolvers();
    waiting.set(id, answer);
    socket.write(Buffer.concat([frame({ id, ...request }, data), ...more.map(part => frame({ id, op: 'data' }, part))]));
    return answer.promise;
  };
  return { ask, socket, answered, provider, send: (header, data) => socket.write(frame(header, data)) };
}

// Until `check` holds, or `ms` have passed.
const until = async (check, ms = Infinity) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await delay(10); };

test('hello is answered at once; each operation is one callback of its tool with its arguments, its answer as given', async t => {
  const project = await fakeProject(t, { 'notes.txt': 'hello', 'src/a.js': 'a' });
  const { ask } = await layerSide(t, project);
  assert.deepEqual((await ask({ op: 'hello', protocol: 1, root: '/workspace/view/ws' })).header, { id: 1, protocol: 1, generation: 1 });
  assert.deepEqual((await ask({ op: 'hello', protocol: 2, root: '/workspace/view/ws' })).header, { id: 2, generation: 1, error: 'EPROTO' });
  assert.equal(project.calls.length, 0);

  const { attr } = (await ask({ op: 'stat', path: 'notes.txt' })).header;
  assert.deepEqual(attr, { type: 'file', size: 5, mode: 0o644, mtime: 0, version: '1:r1' });
  const page = (await ask({ op: 'readdir', path: '', cookie: '', limit: 1 })).header;
  assert.deepEqual(page.entries.map(entry => entry.name), ['notes.txt']);
  assert.deepEqual((await ask({ op: 'readdir', path: '', cookie: page.cookie, limit: 1 })).header.entries.map(entry => entry.name), ['src']);
  const read = await ask({ op: 'read', path: 'notes.txt', version: attr.version, offset: 1, length: MiB });
  assert.deepEqual(read.header, { id: 6, size: 5, generation: 1 });
  assert.equal(read.data.toString(), 'ello');
  assert.equal((await ask({ op: 'create', path: 'new.txt', mode: 0o600, exclusive: true })).header.created, true);
  assert.equal((await ask({ op: 'mkdir', path: 'dir', mode: 0o755 })).header.attr.type, 'dir');
  assert.deepEqual((await ask({ op: 'rename', from: 'new.txt', to: 'dir/new.txt', toDir: false })).header, { id: 9, generation: 1 });
  assert.equal((await ask({ op: 'truncate', path: 'dir/new.txt', size: 3 })).header.attr.size, 3);
  assert.deepEqual((await ask({ op: 'unlink', path: 'dir/new.txt' })).header, { id: 11, generation: 1 });
  assert.deepEqual((await ask({ op: 'rmdir', path: 'dir' })).header, { id: 12, generation: 1 });
  const missing = await ask({ op: 'stat', path: 'missing' });
  assert.deepEqual([missing.header, missing.data.length], [{ id: 13, error: 'ENOENT', generation: 1 }, 0]);
  assert.deepEqual(project.calls, [
    { op: 'stat', path: 'notes.txt' },
    { op: 'readdir', path: '', cookie: '', limit: 1 },
    { op: 'readdir', path: '', cookie: 'notes.txt', limit: 1 },
    { op: 'read', path: 'notes.txt', version: '1:r1', offset: 1, length: MiB },
    { op: 'create', path: 'new.txt', mode: 0o600, exclusive: true },
    { op: 'mkdir', path: 'dir', mode: 0o755 },
    { op: 'rename', from: 'new.txt', to: 'dir/new.txt', toDir: false },
    { op: 'truncate', path: 'dir/new.txt', size: 3 },
    { op: 'unlink', path: 'dir/new.txt' },
    { op: 'rmdir', path: 'dir' },
    { op: 'stat', path: 'missing' },
  ]);
  // An operation the project machine has no tool for is not asked of it.
  assert.deepEqual((await ask({ op: 'chmod', path: 'notes.txt' })).header, { id: 14, generation: 1, error: 'ENOTSUP' });
  assert.equal(project.calls.length, 11);
});

test('a commit over one callback goes in staged pieces that each fit one, whole at the project machine; a 1 MiB read in one', async t => {
  const big = Buffer.alloc(3 * MiB + 5);
  for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 251;
  const project = await fakeProject(t, { 'big.bin': big.subarray(0, MiB) });
  const { ask } = await layerSide(t, project);
  const { version } = (await ask({ op: 'stat', path: 'big.bin' })).header.attr;
  const read = await ask({ op: 'read', path: 'big.bin', version, offset: 0, length: MiB });
  assert.deepEqual(read.data, big.subarray(0, MiB));
  // As the Layer sends it: the first MiB with the commit, the rest in continuation frames.
  const parts = [MiB, 2 * MiB, 3 * MiB].map(at => big.subarray(at, at + MiB));
  const committed = await ask({ op: 'commit', path: 'big.bin', base: version, size: big.length, segments: [[0, big.length]], length: big.length },
    big.subarray(0, MiB), parts);
  assert.equal(committed.header.attr.size, big.length);
  assert.deepEqual(project.bytes('big.bin'), big);
  assert.ok(project.largest <= MiB, String(project.largest));
  assert.deepEqual(project.calls.slice(2).map(call => [call.op, call.upload]),
    [['upload', undefined], ...['1', '1', '1', '1', '1'].map(id => ['upload', id]), ['commit', '1']]);
  // A small one goes whole with its commit.
  const small = await ask({ op: 'commit', path: 'big.bin', base: committed.header.attr.version, size: 2, segments: [[0, 2]], length: 2 }, Buffer.from('ok'));
  assert.equal(small.header.attr.size, 2);
  assert.deepEqual(project.calls.at(-1), { op: 'commit', path: 'big.bin', base: committed.header.attr.version, size: 2, segments: [[0, 2]], length: 2 });
});

test('a conflict, the safe mode and a revocation come back as the project machine gave them, generations included', async t => {
  const project = await fakeProject(t, { 'notes.txt': 'hello' });
  const { ask } = await layerSide(t, project);
  const { version } = (await ask({ op: 'stat', path: 'notes.txt' })).header.attr;
  project.change('notes.txt', 'changed by another');
  const commit = base => ask({ op: 'commit', path: 'notes.txt', base, size: 2, segments: [[0, 2]], length: 2 }, Buffer.from('hi'));
  assert.deepEqual((await commit(version)).header, { id: 2, error: 'CONFLICT', generation: 1 });
  project.setMode('safe');
  const safe = (await ask({ op: 'stat', path: 'notes.txt' })).header;
  assert.deepEqual([safe.generation, safe.attr.readOnly], [2, true]);
  assert.deepEqual((await commit(safe.attr.version)).header, { id: 4, error: 'EROFS', generation: 2,
    message: '项目机是只读（safe）档位，不允许写入或答复卡片；只能用 handUp: true 把卡片交回上一层' });
  project.revoke();
  assert.deepEqual((await ask({ op: 'read', path: 'notes.txt', version: safe.attr.version, offset: 0, length: 10 })).header,
    { id: 5, error: 'ESTALE', generation: 3, message: '连接或授权已失效' });
  // What the provider answers itself is of the latest generation it has seen.
  assert.equal((await ask({ op: 'chmod', path: 'notes.txt' })).header.generation, 3);
  assert.equal(project.content('notes.txt'), 'changed by another');
});

test('a cancel reaches the project machine, a held call waits as long as it is held, and the Layer gone ends what is in flight', async t => {
  const project = await fakeProject(t, { slow: '', held: '', gone: '' });
  const holds = new Map(['slow', 'held', 'gone'].map(path => [path, Promise.withResolvers()]));
  project.hold = (op, { path }) => holds.get(path)?.promise;
  const { ask, send, answered, socket } = await layerSide(t, project);
  const slow = ask({ id: 10, op: 'stat', path: 'slow' });
  const held = ask({ id: 11, op: 'stat', path: 'held' });
  await until(() => project.calls.length === 2);
  send({ id: 12, op: 'cancel', target: 10 });
  await until(() => project.cancelled.length === 1);
  assert.deepEqual(project.cancelled, [{ op: 'stat', path: 'slow' }]);
  await delay(1500);
  holds.get('held').resolve();
  assert.equal((await held).header.attr.type, 'file');
  // The protocol lets a cancelled request be answered or not: it is, ECANCELED; the cancel itself is not.
  assert.deepEqual((await slow).header, { id: 10, generation: 1, error: 'ECANCELED' });
  assert.ok(!answered.includes(12));
  // More than the runtime takes at once wait here for one to end.
  const many = Array.from({ length: 10 }, (_, i) => ask({ id: 20 + i, op: 'stat', path: 'gone' }));
  await until(() => project.calls.length === 10);
  await delay(100);
  assert.equal(project.calls.length, 10);
  socket.destroy();
  await until(() => project.cancelled.length === 9);
  assert.equal(project.calls.length, 10);
  void many;
});

// A turn with writes in flight at the project machine (8, as many as are sent at once), two waiting here, and a commit whose
// frames are still arriving.
async function busyTurn(t, side, project) {
  const versions = {};
  for (const name of [...Array.from({ length: 10 }, (_, i) => `f${i}`), 'big.bin'])
    versions[name] = (await side.ask({ op: 'stat', path: name })).header.attr.version;
  const approval = Promise.withResolvers();
  project.hold = () => approval.promise;
  const asked = project.calls.length;
  const writes = Array.from({ length: 10 }, (_, i) =>
    side.ask({ op: 'commit', path: `f${i}`, base: versions[`f${i}`], size: 2, segments: [[0, 2]], length: 2 }, Buffer.from('hi')));
  const big = side.ask({ id: 99, op: 'commit', path: 'big.bin', base: versions['big.bin'], size: 2 * MiB, segments: [[0, 2 * MiB]], length: 2 * MiB },
    Buffer.alloc(MiB, 1));
  await until(() => project.calls.length === asked + 8);
  return { writes, big, approval, sent: project.calls.length };
}

test('the turn\'s cancel ends its writes waiting, in flight and arriving: none reaches the project machine after it', async t => {
  const project = await fakeProject(t, { ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, 'old'])), 'big.bin': '' });
  const side = await layerSide(t, project);
  const { writes, big, approval, sent } = await busyTurn(t, side, project);
  side.provider.cancel();
  for (const write of writes) assert.equal((await write).header.error, 'ECANCELED');
  // Those in flight are cancelled at the project machine.
  await until(() => project.cancelled.length === 8);
  // The rest of the commit still comes, and is let go.
  side.send({ id: 99, op: 'data' }, Buffer.alloc(MiB, 2));
  assert.equal((await big).header.error, 'ECANCELED');
  approval.resolve();
  await delay(200);
  assert.equal(project.calls.length, sent);
  assert.ok(!project.calls.some(call => call.path === 'big.bin' && call.op !== 'stat'));
  for (let i = 0; i < 10; i++) assert.equal(project.content(`f${i}`), 'old');
  // The session goes on: the next turn's operations are sent.
  project.hold = async () => {};
  assert.equal((await side.ask({ op: 'stat', path: 'f0' })).header.attr.size, 3);
});

// openRun as the Core entry drives it, agy a stand-in whose input the test reads: a session/cancel ends the turn's file operations
// before agy is told.
test('a session/cancel ends the turn\'s file operations before it is passed to agy', async t => {
  const project = await fakeProject(t, { ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, 'old'])), 'big.bin': '' });
  const stop = new AbortController(), told = [];
  const closed = Promise.withResolvers();
  stop.signal.addEventListener('abort', () => closed.resolve({ code: 0, signal: null }));
  let side, turn;
  const stdout = new PassThrough();
  const stdin = new Writable({ write(chunk, encoding, done) {
    const message = JSON.parse(chunk);
    told.push(message.method);
    const answer = result => stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
    if (message.method === 'initialize') answer({ protocolVersion: 1, agentCapabilities: {} });
    if (message.method === 'session/new') answer({ sessionId: randomUUID() });
    if (message.method === 'session/prompt') turn = busyTurn(t, side, project);
    done();
  } });
  const native = await openRun({ directory: await mkdtemp('/tmp/agy-fp-run-'), stop, signal: stop.signal, core: true, layer: true,
    forward: forwardTo(project.url), executable: async () => process.execPath,
    launch: async run => {
      side = await layerSide(t, project, run.forward);
      run.files = side.provider;
      Object.assign(run, { child: { stdin, stdout }, closed: closed.promise });
    } });
  t.after(async () => { stop.abort(); await native.done; });
  const answers = new Map();
  void (async () => { for await (const message of native.output) if (!message.method) answers.get(message.id)?.resolve(message); })();
  const ask = (id, method, params) => {
    answers.set(id, Promise.withResolvers());
    void native.send({ jsonrpc: '2.0', id, method, params });
    return answers.get(id).promise;
  };
  await ask(1, 'initialize', { protocolVersion: 1, _meta: { coda: { providerMcpNames: [FILES_SERVER] } } });
  const { sessionId } = (await ask(2, 'session/new', { cwd: '/project', mcpServers: [] })).result;
  void ask(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'write' }] });
  const { writes, approval, sent } = await until(() => turn).then(() => turn);
  await native.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  assert.deepEqual(told, ['initialize', 'session/new', 'session/prompt', 'session/cancel']);
  // The approvals end only once those in flight are cancelled (or in a second): then nothing more may be sent.
  await until(() => project.cancelled.length === 8, 1000);
  approval.resolve();
  for (const write of writes) assert.equal((await write).header.error, 'ECANCELED');
  await delay(200);
  assert.equal(project.calls.length, sent);
});

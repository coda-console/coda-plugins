// The adapter as a Layer mount's provider (agent/files-provider.mjs), driven here as the Layer drives it (agent-layer
// research/provider/README.md, protocol 1), against the project machine's file callbacks (fake-project-files.mjs).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { filesProvider } from '../../../plugins/antigravity/agent/files-provider.mjs';
import { openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { FILES_SERVER, fakeProject, forwardTo, refusal } from './fake-project-files.mjs';

const MiB = 1024 * 1024;

function frame(header, data = Buffer.alloc(0)) {
  const head = Buffer.from(JSON.stringify(header));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  return Buffer.concat([length, head, size, data]);
}

// The Layer's end of the connection: `ask` sends a request (and continuation frames) and resolves with its answer. `options` are
// filesProvider's.
async function layerSide(t, project, forward = forwardTo(project.url), options) {
  const dir = await mkdtemp('/tmp/agy-fp-');
  let provider, socket;
  t.after(async () => {
    socket?.destroy();
    provider?.close();
    await rm(dir, { recursive: true, force: true });
  });
  provider = await filesProvider(join(dir, 'p'), FILES_SERVER, forward, options);
  socket = connect(provider.path);
  await once(socket, 'connect');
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
  assert.deepEqual((await ask({ op: 'spawn', path: '/bin/echo', argv: ['echo'], cwd: '', env: {} })).header,
    { id: 6, error: 'ESTALE', generation: 3, message: '连接或授权已失效' });
  assert.deepEqual(project.spawned, []);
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
  // More than the file operations' share of the runtime's callbacks (4) wait here for one to end.
  const many = Array.from({ length: 10 }, (_, i) => ask({ id: 20 + i, op: 'stat', path: 'gone' }));
  await until(() => project.calls.length === 6);
  await delay(100);
  assert.equal(project.calls.length, 6);
  socket.destroy();
  await until(() => project.cancelled.length === 5);
  assert.equal(project.calls.length, 6);
  void many;
});

// A turn with writes in flight at the project machine (4, as many file changes as are sent at once), six waiting here, and a commit whose
// frames are still arriving.
async function busyTurn(t, side, project) {
  const versions = {};
  for (const name of [...Array.from({ length: 10 }, (_, i) => `f${i}`), 'big.bin'])
    versions[name] = (await side.ask({ op: 'stat', path: name })).header.attr.version;
  const approval = Promise.withResolvers();
  t.after(() => approval.resolve());
  project.hold = () => approval.promise;
  const asked = project.calls.length;
  const writes = Array.from({ length: 10 }, (_, i) =>
    side.ask({ op: 'commit', path: `f${i}`, base: versions[`f${i}`], size: 2, segments: [[0, 2]], length: 2 }, Buffer.from('hi')));
  // Only the start needs to arrive before cancellation. A full MiB here can still be queued
  // on the socket when the first four callbacks arrive, leaving the test waiting on its own approval.
  const big = side.ask({ id: 99, op: 'commit', path: 'big.bin', base: versions['big.bin'], size: MiB + 1, segments: [[0, MiB + 1]], length: MiB + 1 },
    Buffer.of(1));
  await until(() => project.calls.length === asked + 4);
  return { writes, big, approval, sent: project.calls.length };
}

test('the turn\'s cancel ends its writes waiting, in flight and arriving: none reaches the project machine after it', { timeout: 30_000 }, async t => {
  const project = await fakeProject(t, { ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, 'old'])), 'big.bin': '' });
  const side = await layerSide(t, project);
  const { writes, big, approval, sent } = await busyTurn(t, side, project);
  side.provider.cancel();
  for (const write of writes) assert.equal((await write).header.error, 'ECANCELED');
  // Those in flight are cancelled at the project machine.
  await until(() => project.cancelled.length === 4);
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
test('a session/cancel ends the turn\'s file operations before it is passed to agy', { timeout: 30_000 }, async t => {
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
  const directory = await mkdtemp('/tmp/agy-fp-run-');
  let native;
  t.after(async () => {
    stop.abort();
    try { await native?.done; }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  native = await openRun({ directory, stop, signal: stop.signal,
    forward: forwardTo(project.url), executable: async () => process.execPath,
    launch: async run => {
      side = await layerSide(t, project, run.forward);
      run.files = side.provider;
      Object.assign(run, { child: { stdin, stdout }, closed: closed.promise });
    } });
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
  await until(() => project.cancelled.length === 4, 1000);
  approval.resolve();
  for (const write of writes) assert.equal((await write).header.error, 'ECANCELED');
  await delay(200);
  assert.equal(project.calls.length, sent);
});

// All of a process's output stream, as the Layer reads it: answers of at most `length` bytes until its end.
async function drain(ask, process, length = MiB) {
  const parts = [];
  for (;;) {
    const { header, data } = await ask({ op: 'output', process, stream: 'stdout', length });
    assert.equal(header.error, undefined, JSON.stringify(header));
    if (header.eof) return Buffer.concat(parts);
    assert.ok(data.length > 0 && data.length <= length);
    parts.push(data);
  }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a process: its start (a terminal asked for runs on pipes), input, output and end are one call each, its exit status as given', async t => {
  const project = await fakeProject(t, { 'notes.txt': 'hello' });
  const { ask } = await layerSide(t, project);
  // A shell every system has (Linux runners have no zsh: the project machine's start would end at once, 127, before any input).
  const spawned = await ask({ op: 'spawn', path: '/bin/sh', argv: ['sh', '-c', 'cat; ls; echo oops >&2; exit 3'], cwd: '', env: { TERM: 'dumb' },
    group: true, pty: { rows: 24, cols: 80 } });
  assert.deepEqual(spawned.header, { id: 1, process: 'cmd_1', generation: 1 });
  assert.deepEqual(project.spawned.map(({ id, pid, ...rest }) => rest), [{ path: '/bin/sh', argv: ['sh', '-c', 'cat; ls; echo oops >&2; exit 3'], cwd: '',
    env: { TERM: 'dumb' }, group: true, stdin: 'pipe', stdout: 'pipe', stderr: 'stdout' }]);
  assert.deepEqual((await ask({ op: 'write', process: 'cmd_1' }, Buffer.from('typed\n'))).header, { id: 2, generation: 1 });
  assert.deepEqual((await ask({ op: 'write', process: 'cmd_1', eof: true })).header, { id: 3, generation: 1 });
  assert.equal((await drain(ask, 'cmd_1')).toString(), 'typed\nnotes.txt\noops\n');
  assert.deepEqual((({ id, ...rest }) => rest)((await ask({ op: 'wait', process: 'cmd_1' })).header), { exit: 3, generation: 1 });
  // Pipes asked for are pipes; an error of the project machine comes back as it is.
  const piped = await ask({ op: 'spawn', path: '/bin/sh', argv: ['sh', '-c', 'kill -TERM $$'], cwd: '', env: {}, stdin: 'null', stdout: 'pipe', stderr: 'pipe' });
  assert.deepEqual(project.spawned[1].stderr, 'pipe');
  // The Layer reads no more of them (the guest closed its ends): its end is asked for then.
  for (const stream of ['stdout', 'stderr']) await ask({ op: 'close', process: piped.header.process, stream });
  assert.deepEqual((({ id, ...rest }) => rest)((await ask({ op: 'wait', process: piped.header.process })).header), { signal: 'SIGTERM', generation: 1 });
  assert.deepEqual((({ id, ...rest }) => rest)((await ask({ op: 'signal', process: 'cmd_9', signal: 'SIGTERM' })).header), { error: 'ESRCH', generation: 1 });
  assert.equal((await ask({ op: 'spawn', path: '/no/such', argv: ['x'], cwd: '', env: {} })).header.error, 'ENOENT');
  assert.deepEqual(project.calls.map(call => call.op).filter(op => op !== 'output'), ['spawn', 'write', 'write', 'wait', 'spawn', 'close', 'close', 'wait', 'signal', 'spawn']);
});

test('input over 512 KiB goes in writes of that in order, answered once all are taken; output comes in reads of what is asked', async t => {
  const big = Buffer.alloc(MiB + 3);
  for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 251;
  const project = await fakeProject(t);
  const { ask } = await layerSide(t, project);
  const { process } = (await ask({ op: 'spawn', path: '/bin/cat', argv: ['cat'], cwd: '', env: {}, stdin: 'pipe', stdout: 'pipe', stderr: 'null' })).header;
  const output = drain(ask, process, 300 * 1024);
  // As the Layer sends it: at most 1 MiB a write.
  assert.equal((await ask({ op: 'write', process }, big.subarray(0, MiB))).header.error, undefined);
  assert.equal((await ask({ op: 'write', process }, big.subarray(MiB))).header.error, undefined);
  await ask({ op: 'write', process, eof: true });
  assert.deepEqual(await output, big);
  assert.deepEqual(project.writes, [512 * 1024, 512 * 1024, 3]);
  assert.ok(project.largest <= MiB, String(project.largest));
  assert.equal((await ask({ op: 'wait', process })).header.exit, 0);
});

test('a call refused for want of room (EAGAIN, the entrance\'s 503) is asked again until it runs: nothing lost, nothing twice', async t => {
  const project = await fakeProject(t);
  const refused = new Set();
  // Each operation's first call is refused (a start only by the entrance: see below), its second turned away at the entrance, then
  // it runs.
  project.busy = op => op !== 'spawn' && !refused.has(op) && refused.add(op);
  project.full = op => !refused.has(op + '503') && refused.add(op + '503');
  const { ask } = await layerSide(t, project);
  const { header } = await ask({ op: 'spawn', path: '/bin/sh', argv: ['sh', '-c', 'read line; echo "got $line"; exit 4'], cwd: '', env: {}, pty: { rows: 1, cols: 1 } });
  assert.equal(header.process, 'cmd_1');
  assert.equal((await ask({ op: 'write', process: 'cmd_1' }, Buffer.from('once\n'))).header.error, undefined);
  assert.equal((await drain(ask, 'cmd_1')).toString(), 'got once\n');
  assert.deepEqual((await ask({ op: 'wait', process: 'cmd_1' })).header, { id: 5, exit: 4, generation: 1 });
  assert.equal(project.spawned.length, 1);
  assert.deepEqual(project.writes, [5]);
  const asked = op => project.calls.filter(call => call.op === op).length;
  assert.deepEqual([asked('spawn'), asked('write'), asked('wait')], [2, 3, 3]);
});

test('a start the project machine refuses EAGAIN after its approval goes to the Layer as it is: approved once, not asked again', async t => {
  const project = await fakeProject(t);
  const side = await layerSide(t, project);
  // As many processes as the project machine runs at once.
  for (let i = 0; i < 16; i++) await side.ask({ op: 'spawn', path: '/bin/sleep', argv: ['sleep', '30'], cwd: '', env: {}, group: true });
  let approvals = 0;
  project.hold = op => { if (op === 'spawn') approvals++; };
  const { header } = await side.ask({ op: 'spawn', path: '/bin/echo', argv: ['echo', 'one more'], cwd: '', env: {} });
  assert.deepEqual((({ id, ...rest }) => rest)(header), { error: 'EAGAIN', generation: 1 });
  await delay(300);
  assert.equal(approvals, 1);
  assert.equal(project.calls.filter(call => call.op === 'spawn').length, 17);
});

// What the Layer does with each process it starts: its end asked for at once, its output read as it comes, its input written.
test('no wait for an end and no start held for approval keeps any process from its output or input: many under backpressure all finish', async t => {
  const project = await fakeProject(t);
  const approval = Promise.withResolvers();
  project.hold = (op, { argv }) => op === 'spawn' && argv[1] === 'held' ? approval.promise : undefined;
  const side = await layerSide(t, project);
  // Ten processes each writing 3 MB (three times what the project machine holds of a stream), their ends asked for before their
  // output is read; one more that reads 2 MiB of input before it writes them back.
  const size = 3_000_000, input = Buffer.alloc(2 * MiB, 7);
  const start = async (argv, streams) => {
    const { process } = (await side.ask({ op: 'spawn', path: argv[0], argv, cwd: '', env: {}, ...streams })).header;
    return { process, end: side.ask({ op: 'wait', process }) };
  };
  const writers = [];
  for (let i = 0; i < 10; i++) writers.push(await start(['/bin/sh', '-c', `head -c ${size} /dev/zero`], { pty: { rows: 24, cols: 80 } }));
  const cat = await start(['/bin/cat'], { stdin: 'pipe', stdout: 'pipe', stderr: 'null' });
  // Starts held for an approval, more than the share of starts and file changes.
  const held = Array.from({ length: 6 }, () => side.ask({ op: 'spawn', path: '/bin/echo', argv: ['echo', 'held'], cwd: '', env: {} }));
  await until(() => project.calls.filter(call => call.op === 'spawn').length === 11 + 4);
  const runs = writers.map(async ({ process, end }) => [(await drain(side.ask, process)).length, (await end).header.exit]);
  const echo = (async () => {
    const output = drain(side.ask, cat.process);
    for (let at = 0; at < input.length; at += MiB)
      assert.equal((await side.ask({ op: 'write', process: cat.process }, input.subarray(at, at + MiB))).header.error, undefined);
    await side.ask({ op: 'write', process: cat.process, eof: true });
    return [(await output).equals(input), (await cat.end).header.exit];
  })();
  assert.deepEqual(await Promise.all(runs), Array.from({ length: 10 }, () => [size, 0]));
  assert.deepEqual(await echo, [true, 0]);
  approval.resolve();
  for (const each of held) assert.equal((await each).header.error, undefined);
});

// Processes that run on, their ends asked for, as many as the ends' share: one that ended among them is told at once.
// An authorization that allows no commands (the project machine listed no `files__spawn`): a start is refused here, EACCES, and
// logged; the project machine is not asked. Its files are, as before.
test('without commands a start is answered EACCES and logged, the project machine not asked; files go on', async t => {
  const project = await fakeProject(t, { 'notes.txt': 'hello' });
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const side = await layerSide(t, project, undefined, { commands: false });
  const { header } = await side.ask({ op: 'spawn', path: '/bin/zsh', argv: ['zsh', '-c', 'echo hi'], cwd: '', env: {} });
  assert.deepEqual((({ id, ...rest }) => rest)(header), { error: 'EACCES', generation: 1 });
  assert.deepEqual(logged, ['Antigravity Layer 的进程启动没有转给项目机：这次授权不允许跑命令']);
  assert.equal((await side.ask({ op: 'stat', path: 'notes.txt' })).header.attr.size, 5);
  assert.deepEqual(project.calls.map(call => call.op), ['stat']);
});

// Each step is waited for by what it leaves behind, never by a count it could pass unseen, and no longer than a few seconds.
test('an end is told as it comes, whatever else runs on: two that run on do not hold back the end of a third', { timeout: 30_000 }, async t => {
  const project = await fakeProject(t);
  const side = await layerSide(t, project);
  const start = async command => (await side.ask({ op: 'spawn', path: '/bin/sh', argv: ['sh', '-c', command], cwd: '', env: {}, group: true })).header.process;
  const servers = [await start('sleep 30'), await start('sleep 30')];
  const ends = servers.map(process => side.ask({ op: 'wait', process }));
  // Both ends asked for at the project machine: the ends' share taken.
  const asked = () => servers.every(process => project.calls.some(call => call.op === 'wait' && call.process === process));
  await until(asked, 5000);
  assert.ok(asked(), JSON.stringify(project.calls));
  const third = await start('exit 5');
  const at = Date.now();
  assert.deepEqual((({ id, ...rest }) => rest)((await side.ask({ op: 'wait', process: third })).header), { exit: 5, generation: 1 });
  assert.ok(Date.now() - at < 3000, `${Date.now() - at} ms`);
  // The others are still asked for, each a second at a time, and told once they end.
  assert.ok(project.calls.filter(call => call.op === 'wait' && call.process === servers[0]).every(call => call.timeout === 1000));
  for (const process of servers) await side.ask({ op: 'signal', process, signal: 'SIGTERM', group: true });
  for (const end of ends) assert.equal((await end).header.signal, 'SIGTERM');
});

test('a program of the mount is started by its path from the checkout\'s root, wherever the checkout is; one elsewhere as it is', async t => {
  const project = await fakeProject(t, { 'bin/tool': '#!/bin/sh\necho "tool in $(pwd -P | sed s,.*/,,) with $1"\n' });
  await chmod(join(project.dir, 'bin/tool'), 0o755);
  const side = await layerSide(t, project);
  await side.ask({ op: 'hello', protocol: 1, root: '/workspace/view/ws' });
  const run = async (path, cwd) => {
    const { process } = (await side.ask({ op: 'spawn', path, argv: ['tool', 'arg'], cwd, env: {}, stdout: 'pipe' })).header;
    return (await drain(side.ask, process)).toString();
  };
  assert.equal(await run('/workspace/view/ws/bin/tool', 'bin'), 'tool in bin with arg\n');
  assert.equal(await run('/bin/echo', ''), 'arg\n');
  assert.deepEqual(project.spawned.map(spawned => spawned.path), ['bin/tool', '/bin/echo']);
});

test('the turn\'s cancel ends a start held for approval, not a process going: its end is told as the project machine ends it', async t => {
  const project = await fakeProject(t);
  const approval = Promise.withResolvers();
  project.hold = op => op === 'spawn' ? approval.promise : undefined;
  const side = await layerSide(t, project);
  const held = side.ask({ op: 'spawn', path: '/bin/echo', argv: ['echo', 'never'], cwd: '', env: {} });
  await until(() => project.calls.length === 1);
  side.provider.cancel();
  assert.deepEqual((await held).header, { id: 1, generation: 1, error: 'ECANCELED' });
  await until(() => project.cancelled.length === 1);
  approval.resolve();
  await delay(100);
  assert.deepEqual(project.spawned, []);

  project.hold = async () => {};
  const { process } = (await side.ask({ op: 'spawn', path: '/bin/sleep', argv: ['sleep', '30'], cwd: '', env: {}, group: true, stdout: 'pipe' })).header;
  const end = side.ask({ op: 'wait', process });
  const output = side.ask({ op: 'output', process, stream: 'stdout', length: 10 });
  await until(() => project.calls.filter(call => call.op === 'wait').length === 1);
  side.provider.cancel();
  await delay(200);
  assert.deepEqual(side.answered, [1, 2]);
  // The project machine ends the turn's processes as it is cancelled.
  project.endTurn();
  assert.deepEqual((await end).header, { id: 3, signal: 'SIGKILL', generation: 1 });
  assert.equal((await output).header.eof, true);
});

test('the Layer gone, what it started and did not wait for is killed with its group at the project machine', async t => {
  const project = await fakeProject(t);
  const side = await layerSide(t, project);
  const started = [];
  for (const command of ['sleep 30', 'exit 0']) {
    const { process } = (await side.ask({ op: 'spawn', path: '/bin/sh', argv: ['sh', '-c', command], cwd: '', env: {}, group: true })).header;
    started.push(process);
  }
  assert.equal((await side.ask({ op: 'wait', process: started[1] })).header.exit, 0);
  side.socket.destroy();
  await until(() => project.killed.length === 1, 2000);
  assert.deepEqual(project.killed, [{ id: started[0], signal: 'SIGKILL', group: true }]);
  await until(() => project.running().length === 0, 2000);
  assert.deepEqual(project.running(), []);
});

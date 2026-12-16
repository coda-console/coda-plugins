// A project machine's workspace files as the lender's adapter reaches them through CODA_ISOLATED_MCP, in the shape of the
// backend's `coda.workspace-files` server (coda backend 9594e20 and 4fbd277, remote-mcp-files.mjs behind isolated-adapter.mjs
// isolatedCallback): `files__<op>` tool calls answered with their result fields or `{ error }`, each with the authorization
// generation it was made under, as JSON text. Files in memory. The test sets the mode (safe: read-only attributes, writes EROFS, no
// process started), whether a turn is going (none: EACCES), revokes (generation + 1, every call ESTALE as an authorization that
// lapsed), changes a file as another writer would (`change`), and holds calls (`hold`, as for an approval).
// Processes (`files__spawn` and what follows one) run for real, in a directory of their own (`dir`, the files given at the start;
// not the files in memory), as the backend's: no PTY (ENOTSUP), at most 16 at once (EAGAIN, once the start was let through), a
// program's path either absolute or, as `cwd`, from the checkout's root (the shape the backend takes up after 4fbd277), a write of
// at most 512 KiB, at most 8
// waiting on an output or an end (more: EAGAIN), their stderr into stdout by a shell. What follows one is answered whatever the
// mode, turn or authorization, whichever generation it is now; a new generation ends those of the one before as the backend's
// `expire` does (backend 972f0b1 remote-mcp-files.mjs): their input and output shut at once, what they held let go, an output read
// of one answered EOF, its end told as it was and then, once told with each stream's, the process forgotten (ESRCH); `endTurn()`
// kills those started (as the backend does when a turn is cancelled). `told[id]`: what each process's output gave, as answered. A wait with `timeout` (ms; the shape agreed with the backend after 0b87863) answers EAGAIN once that
// passes with the process still running, its end left to be told. `busy(op)` true answers a call EAGAIN, `full(op)` true answers it HTTP 503 (the lender's entrance),
// neither running it. Its MCP handshake and `tools/list` list `tools`, a tool of each operation, the wait's with its `timeout` (as
// the backend after 972f0b1); a test may take some away.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { callbackForward } from '../../../plugins/antigravity/agent/callback.mjs';

export const FILES_SERVER = 'coda.workspace-files';
const PAGE_BYTES = 60 * 1024;
// What changes nothing on the project machine; in safe mode anything else is refused before it runs.
const READS = new Set(['stat', 'readdir', 'read', 'upload']);
const FOLLOW = new Set(['write', 'output', 'close', 'wait', 'signal']), POLLS = new Set(['output', 'wait']);
const PROCESSES = 16, POLLING = 8, WRITE_BYTES = 512 * 1024, OUTPUT_BYTES = 1024 * 1024;

class Failure extends Error {
  constructor(code, message) { super(code); this.code = code; this.reason = message; }
}
const fail = (code, message) => { throw new Failure(code, message); };
// What a held call (`hold`) throws to be refused, as an approval declined.
export const refusal = (code, message) => new Failure(code, message);

// A process's output stream, read into a buffer up to OUTPUT_BYTES (past it, the pipe waits), given as it is asked for.
class Output {
  constructor(stream) {
    Object.assign(this, { stream, chunks: [], size: 0, ended: !stream, done: !stream, wake: () => {} });
    stream?.on('data', chunk => {
      this.chunks.push(chunk);
      if ((this.size += chunk.length) >= OUTPUT_BYTES) stream.pause();
      this.wake();
    }).on('end', () => this.shut(false)).on('error', () => this.shut(false));
  }
  async take(length, signal) {
    while (!this.size && !this.ended) await new Promise((resolve, reject) => {
      this.wake = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    if (!this.size) {
      this.done = true;
      return null;
    }
    const data = Buffer.concat(this.chunks), taken = data.subarray(0, length);
    this.chunks = taken.length < data.length ? [data.subarray(taken.length)] : [];
    this.size -= taken.length;
    this.stream?.resume();
    return taken;
  }
  shut(drop = true) {
    if (drop) Object.assign(this, { chunks: [], size: 0 });
    if (drop) this.stream?.destroy();
    this.ended = true;
    this.wake();
  }
}

export async function fakeProject(t, files = {}) {
  const nodes = new Map([['', { type: 'dir', mode: 0o755 }]]);
  let generation = 1, revisions = 0, spawned = 0, polling = 0;
  const uploads = new Map(), running = new Map();
  const dir = await mkdtemp(join(tmpdir(), 'agy-fake-project-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  // A new generation: the processes of those before it are ended, their input and output shut, what they held let go.
  const renew = () => {
    generation++;
    for (const proc of running.values()) if (proc.generation !== generation) {
      proc.child.stdin?.destroy();
      kill(proc);
    }
  };
  const kill = proc => {
    for (const each of Object.values(proc.output)) each.shut();
    try { process.kill(-proc.child.pid, 'SIGKILL'); } catch {}
  };
  const project = {
    mode: 'full', turn: true, revoked: false, calls: [], cancelled: [], largest: 0, dir, spawned: [], writes: [], killed: [], told: {},
    // Called with each tool call before it is answered: what it returns is awaited (an approval held), a change made.
    hold: async () => {},
    busy: () => false, full: () => false,
    url: '', tools: [],
    // Each request whose body is no JSON: its URL, headers and bytes as they came (base64), answered 400.
    garbled: [],
    setMode(mode) { project.mode = mode; renew(); },
    revoke() { project.revoked = true; renew(); },
    // The turn cancelled: what it started is killed.
    endTurn() { for (const proc of running.values()) kill(proc); },
    running: () => [...running.values()].filter(proc => proc.exit === undefined).map(proc => proc.id),
    // Whether a process is still known (not yet forgotten once its end and each stream's were told).
    known: id => running.has(id),
    change(path, content) { Object.assign(nodes.get(path), { data: Buffer.from(content), revision: revision() }); },
    bytes: path => nodes.get(path)?.data,
    content: path => nodes.get(path)?.data?.toString(),
    get generation() { return generation; },
  };
  // A file's revision is never given again; its version is that revision as of the generation it is told in.
  const revision = () => `r${++revisions}`;
  const file = (path, content, mode = 0o644) => nodes.set(path, { type: 'file', mode, data: Buffer.from(content), revision: revision() });
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) nodes.set(parts.slice(0, i).join('/'), { type: 'dir', mode: 0o755 });
    file(path, content);
  }
  const attr = node => ({ type: node.type, size: node.type === 'file' ? node.data.length : 0, mode: node.mode, mtime: 0,
    version: node.type === 'file' ? `${generation}:${node.revision}` : '', ...project.mode === 'safe' ? { readOnly: true } : {} });
  const parent = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  function reach(path) {
    if (path !== '' && nodes.get(parent(path))?.type !== 'dir') fail(nodes.has(parent(path)) ? 'ENOTDIR' : 'ENOENT');
    return nodes.get(path) ?? fail('ENOENT');
  }
  // The revision a version of this generation names; of another, it is stale.
  const named = version => typeof version === 'string' && version.startsWith(`${generation}:`) ? version.slice(`${generation}:`.length) : fail('ESTALE');
  const children = path => [...nodes.keys()].filter(name => name !== '' && parent(name) === path).sort();

  const ops = {
    stat: ({ path }) => ({ attr: attr(reach(path)) }),
    readdir: ({ path, cookie, limit }) => {
      if (reach(path).type !== 'dir') fail('ENOTDIR');
      const entries = [];
      let size = 0, next = '';
      for (const name of children(path).filter(name => name.slice(path ? path.length + 1 : 0) > cookie)) {
        const entry = { name: name.slice(path ? path.length + 1 : 0), attr: attr(nodes.get(name)) };
        size += JSON.stringify(entry).length + 1;
        if (entries.length === limit || size > PAGE_BYTES) { next = entries.at(-1).name; break; }
        entries.push(entry);
      }
      return { entries, cookie: next };
    },
    read: ({ path, version, offset, length }) => {
      const node = nodes.get(path);
      if (!node) fail('ESTALE');
      if (node.type !== 'file') fail('EISDIR');
      if (node.revision !== named(version)) fail('ESTALE');
      return { size: node.data.length, data: node.data.subarray(offset, offset + length).toString('base64') };
    },
    create: ({ path, mode, exclusive }) => {
      const node = nodes.get(path);
      if (node) {
        if (exclusive) fail('EEXIST');
        if (node.type === 'dir') fail('EISDIR');
        return { attr: attr(node), created: false };
      }
      reach(parent(path));
      file(path, '', mode);
      return { attr: attr(nodes.get(path)), created: true };
    },
    upload: ({ upload, data }) => {
      const id = upload ?? String(uploads.size + 1);
      uploads.set(id, [...uploads.get(id) ?? [], Buffer.from(data, 'base64')]);
      return { upload: id, received: Buffer.concat(uploads.get(id)).length };
    },
    commit: ({ path, base, size, segments, length, upload, data }) => {
      const bytes = Buffer.concat([...upload ? uploads.get(upload) ?? fail('EINVAL') : [], Buffer.from(data ?? '', 'base64')]);
      uploads.delete(upload);
      if (bytes.length !== length) fail('EINVAL');
      const node = nodes.get(path);
      if (!node) fail('ESTALE');
      if (node.type !== 'file') fail('EISDIR');
      if (node.revision !== named(base)) fail('CONFLICT');
      const next = Buffer.alloc(size);
      node.data.copy(next, 0, 0, Math.min(size, node.data.length));
      let at = 0;
      for (const [offset, each] of segments) { bytes.copy(next, offset, at, at + each); at += each; }
      Object.assign(node, { data: next, revision: revision() });
      return { attr: attr(node) };
    },
    truncate: ({ path, size }) => {
      const node = reach(path);
      Object.assign(node, { data: Buffer.concat([node.data, Buffer.alloc(Math.max(0, size - node.data.length))]).subarray(0, size), revision: revision() });
      return { attr: attr(node) };
    },
    mkdir: ({ path, mode }) => {
      if (nodes.has(path)) fail('EEXIST');
      if (reach(parent(path)).type !== 'dir') fail('ENOTDIR');
      nodes.set(path, { type: 'dir', mode });
      return { attr: attr(nodes.get(path)) };
    },
    unlink: ({ path }) => {
      if (reach(path).type === 'dir') fail('EPERM');
      nodes.delete(path);
      return {};
    },
    rmdir: ({ path }) => {
      if (path === '') fail('EBUSY');
      if (reach(path).type !== 'dir') fail('ENOTDIR');
      if (children(path).length) fail('ENOTEMPTY');
      nodes.delete(path);
      return {};
    },
    rename: ({ from, to }) => {
      reach(from);
      reach(parent(to));
      for (const name of [...nodes.keys()].filter(name => name === from || name.startsWith(from + '/'))) {
        nodes.set(to + name.slice(from.length), nodes.get(name));
        nodes.delete(name);
      }
      return {};
    },
  };

  // A process runs in its own group, as the backend's commands do: a signal to the group reaches all it started.
  ops.spawn = ({ path, argv, cwd, env, group = false, stdin, stdout, stderr, pty }) => {
    if (pty !== undefined) fail('ENOTSUP');
    if (project.running().length >= PROCESSES) fail('EAGAIN');
    const together = stderr === 'stdout', as = value => value === 'pipe' ? 'pipe' : 'ignore';
    const program = path.startsWith('/') ? path : join(dir, path);
    const run = together ? ['/bin/bash', ['-c', 'exec -a "$0" "$@" 2>&1', argv[0], program, ...argv.slice(1)]] : [program, argv.slice(1), argv[0]];
    const child = spawn(run[0], run[1], { argv0: run[2], cwd: join(dir, cwd), env: { ...process.env, ...env }, detached: true,
      stdio: [as(stdin), as(stdout), together ? 'ignore' : as(stderr)] });
    child.stdin?.on('error', () => {});
    const id = `cmd_${++spawned}`;
    const proc = { id, generation, group, child, output: { stdout: new Output(child.stdout), stderr: new Output(child.stderr) } };
    proc.ended = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (exit, signal) => resolve(proc.exit = signal ? { signal } : { exit }));
    });
    proc.ended.catch(() => running.delete(id));
    running.set(id, proc);
    project.spawned.push({ id, pid: child.pid, path, argv, cwd, env, group, stdin, stdout, stderr });
    return new Promise((resolve, reject) => {
      child.once('spawn', () => resolve({ process: id }));
      child.once('error', error => reject(refusal(error.code === 'ENOENT' ? 'ENOENT' : 'EACCES')));
    });
  };
  const known = id => running.get(id) ?? fail('ESRCH');
  // Once its end and each stream's were told, as the backend forgets one.
  const forget = proc => { if (proc.waited && Object.values(proc.output).every(each => each.done)) running.delete(proc.id); };
  ops.write = ({ process: id, data, eof }) => {
    const proc = known(id), { stdin } = proc.child;
    if (!stdin || stdin.writableEnded || stdin.destroyed || proc.exit) fail('EPIPE');
    if (eof) {
      stdin.end();
      return {};
    }
    const chunk = Buffer.from(data, 'base64');
    if (chunk.length > WRITE_BYTES) fail('EINVAL');
    project.writes.push(chunk.length);
    return new Promise((resolve, reject) => stdin.write(chunk, error => error ? reject(refusal('EPIPE')) : resolve({})));
  };
  ops.output = async ({ process: id, stream, length }, signal) => {
    const proc = known(id);
    const data = await proc.output[stream].take(length, signal);
    // Of a generation gone: what it held is told under none after it.
    if (!data || proc.generation !== generation) { proc.output[stream].done = true; forget(proc); return { eof: true }; }
    project.told[id] = (project.told[id] ?? '') + data;
    return { data: data.toString('base64') };
  };
  ops.close = ({ process: id, stream }) => {
    const proc = known(id);
    proc.output[stream].shut();
    proc.output[stream].done = true;
    forget(proc);
    return {};
  };
  ops.wait = async ({ process: id, timeout }, signal) => {
    const proc = known(id);
    const end = await Promise.race([proc.ended, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      ...timeout === undefined ? [] : [delay(timeout, undefined, { signal }).then(() => fail('EAGAIN'))]]);
    proc.waited = true;
    forget(proc);
    return end;
  };
  ops.signal = ({ process: id, signal, group = false }) => {
    const proc = known(id);
    project.killed.push({ id, signal, group });
    if (proc.exit === undefined) try { process.kill(group && proc.group ? -proc.child.pid : proc.child.pid, signal); } catch {}
    return {};
  };
  t.after(() => { for (const proc of running.values()) kill(proc); });
  project.tools = Object.keys(ops).map(op => ({ name: 'files__' + op, inputSchema: { type: 'object',
    properties: op === 'wait' ? { process: { type: 'string' }, timeout: { type: 'integer', minimum: 0, maximum: 60_000 } } : {} } }));

  const server = createServer(async (request, response) => {
    // A request its caller gave up on as it was sent.
    const bytes = await buffer(request).catch(() => null);
    if (bytes === null) return;
    const body = bytes.toString('utf8');
    project.largest = Math.max(project.largest, bytes.length);
    let message;
    try { message = JSON.parse(body); } catch {
      project.garbled.push({ url: request.url, headers: request.headers, bytes: bytes.toString('base64') });
      return response.writeHead(400).end();
    }
    const { id, method, params } = message;
    const name = params?.name ?? '', op = name.replace(/^files__/, ''), args = params?.arguments ?? {};
    const json = answer => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...answer }));
    if (request.url === `/callback/${FILES_SERVER}` && method === 'initialize')
      return json({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: FILES_SERVER, version: '1' } } });
    if (request.url === `/callback/${FILES_SERVER}` && method === 'notifications/initialized') return response.writeHead(202).end();
    if (request.url === `/callback/${FILES_SERVER}` && method === 'tools/list') return json({ result: { tools: project.tools } });
    if (request.url !== `/callback/${FILES_SERVER}` || method !== 'tools/call' || !ops[op])
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: '工具没有授权' } }));
    const { data: _, ...shown } = args;
    project.calls.push({ op, ...shown });
    if (project.full(op, shown)) return response.writeHead(503).end();
    // A call cancelled while it is held (as for an approval) is not run; one waiting on a process stops waiting.
    let answered = false, gone = false;
    const left = new AbortController();
    response.once('close', () => { if (!answered) { gone = true; left.abort(); project.cancelled.push({ op, ...shown }); } });
    let result, isError = false, poll = false;
    try {
      if (project.busy(op, shown) || POLLS.has(op) && polling >= POLLING) fail('EAGAIN');
      if (POLLS.has(op)) [poll, polling] = [true, polling + 1];
      if (!FOLLOW.has(op)) {
        if (project.revoked) fail('ESTALE', '连接或授权已失效');
        if (!project.turn) fail('EACCES', '工具调用没有活动轮次');
        if (project.mode === 'safe' && !READS.has(op)) fail(op === 'spawn' ? 'EACCES' : 'EROFS', '项目机是只读（safe）档位，不允许写入或答复卡片；只能用 handUp: true 把卡片交回上一层');
        await project.hold(op, shown);
      }
      if (gone) return;
      result = { ...await ops[op](args, left.signal), generation };
    } catch (error) {
      if (gone) return;
      if (!(error instanceof Failure)) throw error;
      isError = true;
      result = { error: error.code, generation, ...error.reason ? { message: error.reason } : {} };
    } finally { if (poll) polling--; }
    answered = true;
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: { ...isError ? { isError } : {}, content: [{ type: 'text', text: JSON.stringify(result) }] } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  project.url = `http://127.0.0.1:${server.address().port}/callback`;
  return project;
}

// openRun's `forward` as the Core isolated entry makes it (agent/isolated-entry.mjs).
export const forwardTo = callback => callbackForward(callback, new AbortController().signal);

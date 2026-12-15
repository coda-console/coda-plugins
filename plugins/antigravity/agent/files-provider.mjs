// The provider of a Layer mount (agent-layer research/provider/README.md, protocol 1) for a lent agy session: each operation the
// Layer asks, of the workspace's files or of a process its `guest.exec` rules gave the project machine, is one call of the project
// machine's tools (`files__<op>` of the server it named in `providerMcpNames`), made through the isolated runtime's MCP callback
// (`forward`, CODA_ISOLATED_MCP). Results, errors, generations, versions and exit statuses go back to the Layer as the project
// machine gave them: nothing is decided here. Only a call refused for want of room is asked again, after a while: one the lender's
// entrance turned away (HTTP 503) went nowhere; one the project machine answered EAGAIN before it ran, but a start (`spawn`) that
// answer comes to after its approval, and so it goes to the Layer as it is (the guest's exec gets EAGAIN) rather than be approved
// twice.
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const HEADER_BYTES = 65536, DATA_BYTES = 1024 * 1024;
// A callback request is at most 1 MiB of JSON (the project machine's REQUEST_BYTES): a commit's bytes go in pieces that fit,
// base64 and all, staged with `files__upload` before the commit carries the last; a process's input goes in writes of at most this.
const PIECE_BYTES = 512 * 1024;
// The isolated runtime takes 16 callbacks at a time, and the project machine 8 waiting on a process (its output or its end): each
// kind of call has its own share of them, the rest of its kind waiting here for one to end, so that what moves a process on (its
// output read, its input written or ended, a stream closed, a signal) is never kept waiting behind what may wait long (an end, a
// start or a file change held for an approval). Neither limit is ever reached by these, and so neither refuses any of them. An end
// holds its place no longer than WAIT_MS: the project machine answers EAGAIN by then if the process still runs, taking nothing, and
// the end is asked for again behind the others waiting, so that one that ended is told whatever else runs on. Output streams share
// theirs: more than 6 of them waiting at once with nothing written keep the others waiting until one has something or ends (a
// command of agy's has one stream).
const ROOMS = { output: 6, wait: 2, write: 2, signal: 2 }, OTHERS = 4, WAIT_MS = 1000;
// A refused call is asked again after this, twice as long each time up to the most, its place given up meanwhile.
const RETRY_MS = 50, RETRY_MOST_MS = 2000;
// What follows a process started: neither a turn's cancel nor its end cuts it short, the process's end is told as it is.
const FOLLOW = new Set(['write', 'output', 'close', 'wait', 'signal']);
const OPS = new Set(['stat', 'readdir', 'read', 'create', 'commit', 'truncate', 'mkdir', 'unlink', 'rmdir', 'rename', 'spawn', ...FOLLOW]);

// What the tools a project machine's provider lists (`tools/list`, as the session's authorization lets it list them) say. `gaps`:
// what this adapter cannot do without, the reads, and a wait that takes a `timeout` where one is listed (the backend after 972f0b1;
// an end is asked for WAIT_MS at a time). `commands`: whether a process may start (`files__spawn`, hidden in safe mode and by a grant
// narrowed to fewer operations). The provider's tools and its process tools came to the backend together: one with the first and
// not the second is only ever an authorization that allows no commands.
export function providerTools(tools) {
  const listed = new Map(tools.map(tool => [tool.name, tool]));
  const gaps = ['stat', 'readdir', 'read'].map(op => 'files__' + op).filter(name => !listed.has(name));
  if (listed.has('files__wait') && !listed.get('files__wait').inputSchema?.properties?.timeout) gaps.push('files__wait.timeout');
  return { gaps, commands: listed.has('files__spawn') };
}

// The project machine runs no process on a terminal (ENOTSUP), and agy runs each command on one: such a process is started on pipes
// instead, its errors into its output, the one stream the Layer reads of a terminal (the guest still has its terminal device, and
// what the process writes comes to it as written). The process has no terminal: isatty is false, nothing interactive works.
const piped = ({ pty: _, ...args }) => ({ ...args, stdin: 'pipe', stdout: 'pipe', stderr: 'stdout' });

function frame(header, data = Buffer.alloc(0)) {
  const head = Buffer.from(JSON.stringify(header));
  const out = Buffer.alloc(8 + head.length + data.length);
  out.writeUInt32BE(head.length, 0);
  head.copy(out, 4);
  out.writeUInt32BE(data.length, 4 + head.length);
  data.copy(out, 8 + head.length);
  return out;
}

// At most `size` taken at once; the rest wait in order, each given the place of one that ends.
function slots(size) {
  let taken = 0;
  const queue = [];
  return {
    async take(signal) {
      signal.throwIfAborted();
      if (taken < size) return void taken++;
      await new Promise((resolve, reject) => {
        const go = () => { signal.removeEventListener('abort', leave); resolve(); };
        const leave = () => { queue.splice(queue.indexOf(go), 1); reject(signal.reason); };
        queue.push(go);
        signal.addEventListener('abort', leave, { once: true });
      });
    },
    give() { const next = queue.shift(); if (next) next(); else taken--; },
  };
}

// Listens at `path` (in a 0700 directory) for the Layer's one connection. `forward(payload, signal)` is openRun's forwarder:
// `{ status, headers, body }` of the POST to `server`. `cancel()` ends the turn's operations: those waiting here are answered
// ECANCELED, those in flight are cancelled at the project machine (and answered so), a commit still arriving is let go and
// answered so once its frames are in; none of them is sent after it. What follows a process is left going: the project machine ends
// the turn's processes as the turn ends, and their ends are told. `close()`, or the Layer gone, kills the processes not yet waited
// for and ends every call in flight. Without `commands` (the session's authorization allows none), a start is answered EACCES
// here and logged, the project machine not asked.
export async function filesProvider(path, server, forward, { commands = true } = {}) {
  const calls = new Map(), others = slots(OTHERS);
  const rooms = Object.fromEntries(Object.entries(ROOMS).map(([name, size]) => [name, slots(size)]));
  rooms.close = rooms.signal;
  // The processes started and not yet waited for.
  const running = new Set();
  // The mount's path in the guest, as the Layer says it hello.
  let generation = 1, next = 0, connection, pending, root;
  const listener = createServer(socket => {
    if (connection) return socket.destroy();
    connection = socket;
    listener.close();
    serve(socket);
  });

  // One project machine call: the tool's JSON result, or `{ error }` with that of the transport.
  async function call(name, args, signal) {
    const room = rooms[name] ?? others;
    const body = () => JSON.stringify({ jsonrpc: '2.0', id: ++next, method: 'tools/call', params: { name: 'files__' + name,
      arguments: name === 'wait' ? { ...args, timeout: WAIT_MS } : args } });
    for (let wait = RETRY_MS; ; wait = Math.min(2 * wait, RETRY_MOST_MS)) {
      await room.take(signal);
      let answer;
      try {
        answer = await forward(JSON.stringify({ server, method: 'POST', headers: { 'content-type': 'application/json' }, body: body() }), signal);
      } finally { room.give(); }
      // The lender's entrance full: the call went nowhere.
      if (answer.status !== 503) {
        if (answer.status !== 200) return { error: 'EIO', message: `项目机文件回调 HTTP ${answer.status}` };
        const reply = JSON.parse(answer.body);
        if (reply.error) return { error: 'EIO', message: `项目机文件回调失败：${reply.error.message}` };
        const result = JSON.parse(reply.result.content[0].text);
        if (result.error !== 'EAGAIN' || name === 'spawn') return result;
      }
      await delay(wait, undefined, { signal });
    }
  }

  // A commit's bytes over one request's piece are staged in order, the commit itself carrying the last.
  async function commit(args, data, signal) {
    let upload, at = 0;
    for (; data.length - at > PIECE_BYTES; at += PIECE_BYTES) {
      const staged = await call('upload', { ...upload ? { upload } : {}, data: data.subarray(at, at + PIECE_BYTES).toString('base64') }, signal);
      if (staged.error) return staged;
      upload = staged.upload;
    }
    return call('commit', { ...args, ...upload ? { upload } : {}, data: data.subarray(at).toString('base64') }, signal);
  }

  // A process's input in writes of a piece each, in order: answered once the last is taken, or as one fails.
  async function write(args, data, signal) {
    let result, at = 0;
    do result = await call('write', { ...args, data: data.subarray(at, at += PIECE_BYTES).toString('base64') }, signal);
    while (!result.error && at < data.length);
    return result;
  }

  // A start as the project machine takes it: on pipes for a terminal, a program of the mount by its path from the checkout's root (as
  // `cwd` is), one elsewhere as it is.
  function started(args) {
    const sent = args.pty ? piped(args) : args;
    return sent.path.startsWith(root + '/') ? { ...sent, path: sent.path.slice(root.length + 1) } : sent;
  }

  async function answer(socket, { id, op, ...args }, data) {
    const stop = new AbortController();
    calls.set(id, { stop, turn: !FOLLOW.has(op) });
    let result;
    try {
      if (op === 'spawn' && !commands) {
        console.error('Antigravity Layer 的进程启动没有转给项目机：这次授权不允许跑命令');
        result = { error: 'EACCES' };
      } else result = op === 'commit' ? await commit(args, data, stop.signal) : op === 'write' && !args.eof ? await write(args, data, stop.signal)
        : await call(op, op === 'spawn' ? started(args) : args, stop.signal);
    } catch (error) {
      // Cancelled by the Layer (it takes no answer then), by the turn's cancel, or as the session ends.
      result = stop.signal.aborted ? { error: 'ECANCELED' } : { error: 'EIO', message: `项目机文件回调失败：${error.message}` };
    } finally { calls.delete(id); }
    if (op === 'spawn' && !result.error) running.add(result.process);
    if (op === 'wait' && !result.error) running.delete(args.process);
    if (Number.isSafeInteger(result.generation) && result.generation > generation) generation = result.generation;
    const { data: bytes, ...header } = result;
    socket.write(frame({ ...header, id, generation: result.generation ?? generation },
      !result.error && (op === 'read' || op === 'output') ? Buffer.from(bytes ?? '', 'base64') : undefined));
  }

  // The Layer gone or the session over: what it started and has not waited for is killed, with its group, at the project machine;
  // every call in flight ends.
  function end() {
    for (const process of running) void call('signal', { process, signal: 'SIGKILL', group: true }, AbortSignal.timeout(5000)).catch(() => {});
    running.clear();
    for (const { stop } of calls.values()) stop.abort();
  }

  function serve(socket) {
    let buffered = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('close', end);
    socket.on('data', chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.length < 4) return;
        const head = buffered.readUInt32BE(0);
        if (head < 1 || head > HEADER_BYTES) return socket.destroy();
        if (buffered.length < 8 + head) return;
        const size = buffered.readUInt32BE(4 + head);
        if (size > DATA_BYTES) return socket.destroy();
        if (buffered.length < 8 + head + size) return;
        let header;
        try { header = JSON.parse(buffered.subarray(4, 4 + head).toString('utf8')); } catch { return socket.destroy(); }
        const data = Buffer.from(buffered.subarray(8 + head, 8 + head + size));
        buffered = buffered.subarray(8 + head + size);
        if (pending) {
          // A commit's continuation frames follow it with nothing between.
          if (header.id !== pending.header.id || header.op !== 'data') return socket.destroy();
          if (!pending.dropped) pending.parts.push(data);
          pending.size += data.length;
        } else if (header.op === 'hello') {
          root = header.root;
          socket.write(frame(header.protocol === 1 ? { id: header.id, protocol: 1, generation } : { id: header.id, generation, error: 'EPROTO' }));
          continue;
        } else if (header.op === 'cancel') {
          calls.get(header.target)?.stop.abort();
          continue;
        } else if (!OPS.has(header.op)) {
          socket.write(frame({ id: header.id, generation, error: 'ENOTSUP' }));
          continue;
        } else pending = { header, parts: [data], size: data.length };
        if (pending.header.op === 'commit' && pending.size < pending.header.length) continue;
        const { header: request, parts, dropped } = pending;
        pending = undefined;
        if (dropped) socket.write(frame({ id: request.id, generation, error: 'ECANCELED' }));
        else void answer(socket, request, Buffer.concat(parts));
      }
    });
  }

  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(path, resolve); });
  return {
    path,
    cancel() {
      for (const { stop, turn } of calls.values()) if (turn) stop.abort();
      if (pending) Object.assign(pending, { parts: [], dropped: true });
    },
    close() {
      listener.close();
      connection?.destroy();
      end();
    },
  };
}

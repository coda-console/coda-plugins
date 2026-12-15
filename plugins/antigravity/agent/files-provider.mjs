// The provider of a Layer mount (agent-layer research/provider/README.md, protocol 1) for a lent agy session: each operation the
// Layer asks is one call of the project machine's file tools (`files__<op>` of the server it named in `providerMcpNames`), made
// through the isolated runtime's MCP callback (`forward`, CODA_ISOLATED_MCP). Results, errors, generations and versions go back to
// the Layer as the project machine gave them: nothing is decided here.
import { createServer } from 'node:net';

const HEADER_BYTES = 65536, DATA_BYTES = 1024 * 1024;
// A callback request is at most 1 MiB of JSON (the project machine's REQUEST_BYTES): a commit's bytes go in pieces that fit,
// base64 and all, staged with `files__upload` before the commit carries the last.
const PIECE_BYTES = 512 * 1024;
// The isolated runtime takes 16 callbacks at a time; the rest wait here for one to end.
const CALLS = 8;
const OPS = new Set(['stat', 'readdir', 'read', 'create', 'commit', 'truncate', 'mkdir', 'unlink', 'rmdir', 'rename']);

function frame(header, data = Buffer.alloc(0)) {
  const head = Buffer.from(JSON.stringify(header));
  const out = Buffer.alloc(8 + head.length + data.length);
  out.writeUInt32BE(head.length, 0);
  head.copy(out, 4);
  out.writeUInt32BE(data.length, 4 + head.length);
  data.copy(out, 8 + head.length);
  return out;
}

// Listens at `path` (in a 0700 directory) for the Layer's one connection. `forward(payload, signal)` is openRun's forwarder:
// `{ status, headers, body }` of the POST to `server`. `cancel()` ends the turn's operations: those waiting here are answered
// ECANCELED, those in flight are cancelled at the project machine (and answered so), a commit still arriving is let go and
// answered so once its frames are in; none of them is sent after it. `close()` ends the connection and every call in flight.
export async function filesProvider(path, server, forward) {
  const calls = new Map(), queue = [];
  let generation = 1, running = 0, next = 0, connection, pending;
  const listener = createServer(socket => {
    if (connection) return socket.destroy();
    connection = socket;
    listener.close();
    serve(socket);
  });

  // One project machine callback: the tool's JSON result, or `{ error }` with that of the transport.
  async function call(name, args, signal) {
    if (running >= CALLS) await new Promise((resolve, reject) => {
      const go = () => { signal.removeEventListener('abort', leave); resolve(); };
      const leave = () => { queue.splice(queue.indexOf(go), 1); reject(signal.reason); };
      queue.push(go);
      signal.addEventListener('abort', leave, { once: true });
    });
    signal.throwIfAborted();
    running++;
    try {
      const body = JSON.stringify({ jsonrpc: '2.0', id: ++next, method: 'tools/call', params: { name: 'files__' + name, arguments: args } });
      const answer = await forward(JSON.stringify({ server, method: 'POST', headers: { 'content-type': 'application/json' }, body }), signal);
      if (answer.status !== 200) return { error: 'EIO', message: `项目机文件回调 HTTP ${answer.status}` };
      const reply = JSON.parse(answer.body);
      if (reply.error) return { error: 'EIO', message: `项目机文件回调失败：${reply.error.message}` };
      return JSON.parse(reply.result.content[0].text);
    } finally {
      running--;
      queue.shift()?.();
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

  async function answer(socket, { id, op, ...args }, data) {
    const stop = new AbortController();
    calls.set(id, stop);
    let result;
    try {
      result = op === 'commit' ? await commit(args, data, stop.signal) : await call(op, args, stop.signal);
    } catch (error) {
      // Cancelled by the Layer (it takes no answer then), by the turn's cancel, or as the session ends.
      result = stop.signal.aborted ? { error: 'ECANCELED' } : { error: 'EIO', message: `项目机文件回调失败：${error.message}` };
    } finally { calls.delete(id); }
    if (Number.isSafeInteger(result.generation) && result.generation > generation) generation = result.generation;
    const { data: bytes, ...header } = result;
    socket.write(frame({ ...header, id, generation: result.generation ?? generation },
      !result.error && op === 'read' ? Buffer.from(bytes ?? '', 'base64') : undefined));
  }

  function serve(socket) {
    let buffered = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('close', () => { for (const stop of calls.values()) stop.abort(); });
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
          socket.write(frame(header.protocol === 1 ? { id: header.id, protocol: 1, generation } : { id: header.id, generation, error: 'EPROTO' }));
          continue;
        } else if (header.op === 'cancel') {
          calls.get(header.target)?.abort();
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
      for (const stop of calls.values()) stop.abort();
      if (pending) Object.assign(pending, { parts: [], dropped: true });
    },
    close() {
      listener.close();
      connection?.destroy();
      for (const stop of calls.values()) stop.abort();
    },
  };
}

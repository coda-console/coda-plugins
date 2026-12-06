import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { openIsolated } from '../lib/isolated-session.mjs';

const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback } = process.env;
if (!directory || !callback) throw new Error('缺少 Core 隔离运行时环境');
const stop = new AbortController(), { signal } = stop;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());

async function* frames(input) {
  const lines = createInterface({ input: Readable.fromWeb(input), crlfDelay: Infinity });
  try {
    for await (const line of lines) if (line.length) yield JSON.parse(line);
  } finally { lines.close(); }
}
const processHost = {
  frames: { read: frames },
  async spawn(command, args, options) {
    const child = spawn(command, args, { ...options, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.exited = new Promise(resolve => child.once('close', resolve));
    await once(child, 'spawn');
    return child;
  },
};

const native = await openIsolated(processHost, {
  directory, stop, signal,
  async forward({ server, headers, body }, requestSignal) {
    const response = await fetch(callback + '/' + server, {
      method: 'POST', headers, body, signal: AbortSignal.any([signal, requestSignal]),
    });
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  },
});
async function emit(message) {
  if (!process.stdout.write(JSON.stringify(message) + '\n')) await once(process.stdout, 'drain', { signal });
}
const input = async () => {
  for await (const message of frames(Readable.toWeb(process.stdin))) {
    try { await native.send(message); }
    catch (error) {
      if (!error.rpcCode) throw error;
      if (Object.hasOwn(message, 'id'))
        await emit({ jsonrpc: '2.0', id: message.id, error: { code: error.rpcCode, message: error.message } });
    }
  }
};
try {
  await Promise.race([input(), (async () => { for await (const message of native.output) await emit(message); })()]);
} finally {
  stop.abort();
  process.stdin.destroy();
  await native.done;
}

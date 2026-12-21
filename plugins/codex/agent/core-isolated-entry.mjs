import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { FRAME_BYTES, openIsolated } from '../lib/isolated-session.mjs';
import { selectLayer, takeCandidates } from './lend.mjs';

const candidates = takeCandidates();
const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback } = process.env;
if (!directory || !callback) throw new Error('缺少 Core 隔离运行时环境');
const stop = new AbortController(), { signal } = stop;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());

if (process.env.CODA_CODEX_TEST_LEND === '1') {
  const { codexAdapter, testLend } = await import('./lend-adapter.mjs');
  signal.addEventListener('abort', () => process.stdin.destroy());
  const located = await selectLayer(candidates, codexAdapter().descriptor, signal);
  if (located.supported) await testLend(directory, located.binary);
  else {
    process.stderr.write(located.message + '\n');
    process.exitCode = 1;
    for await (const { id } of readFrames(Readable.toWeb(process.stdin), { maxBytes: FRAME_BYTES })) {
      const error = { code: -32603, message: located.message };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error }) + '\n');
      break;
    }
  }
} else await sealed();

async function sealed() {
  const processHost = {
    frames: { read: readFrames },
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
    for await (const message of readFrames(Readable.toWeb(process.stdin), { maxBytes: FRAME_BYTES })) {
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
}

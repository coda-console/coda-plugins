import { once } from 'node:events';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { readFrames } from '@coda-console/protocol/frames';
import { openRun } from '../friend-runtime.mjs';
import { agyTool } from '../scripts/agy.mjs';
import { cleanroomSettings } from './cleanroom.mjs';

const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback } = process.env;
if (!directory || !callback) throw new Error('缺少 Core 隔离运行时环境');
const stop = new AbortController(), { signal } = stop;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
// What its own stop (a signal it was sent) cuts short, as it starts or later, ends it as asked; anything else is reported.
const stopped = error => { if (!signal.aborted || error?.name !== 'AbortError') throw error; };
const native = await openRun({
  directory, stop, signal, core: true, executable: () => agyTool(),
  cleanroom: cleanroomSettings(process.env, join(process.env.CODA_PLUGIN_STATE ?? directory, 'cleanroom-agy-sha256.json'),
    join(process.env.CODA_PLUGIN_STATE ?? directory, 'cleanroom-layer-sha256.json')),
  async forward(payload, requestSignal) {
    const { server, headers, body } = JSON.parse(payload);
    const response = await fetch(server ? callback + '/' + server : callback, {
      method: 'POST', headers, body, signal: AbortSignal.any([signal, requestSignal]),
    });
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  },
}).catch(stopped);
async function emit(message) {
  if (!process.stdout.write(JSON.stringify(message) + '\n')) await once(process.stdout, 'drain', { signal });
}
const input = async () => {
  for await (const message of readFrames(Readable.toWeb(process.stdin), { maxBytes: 2 * 1024 * 1024 })) {
    try { await native.send(message); }
    catch (error) {
      if (!error.rpcCode) throw error;
      if (Object.hasOwn(message, 'id'))
        await emit({ jsonrpc: '2.0', id: message.id, error: { code: error.rpcCode, message: error.message, ...(error.failure ? { data: error.failure } : {}) } });
      // A run that can open no session (friend-runtime.mjs) ends failed once it said why, for Core to start it again.
      if (error.fatal) throw error;
    }
  }
};
if (native) try {
  await Promise.race([input(), (async () => { for await (const message of native.output) await emit(message); })()]);
} catch (error) {
  stopped(error);
} finally {
  stop.abort();
  process.stdin.destroy();
  await native.done;
}

import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { openRun } from '../friend-runtime.mjs';
import { agyTool } from '../scripts/agy.mjs';
import { callbackForward } from './callback.mjs';
import { startLayer } from './layer.mjs';
import { signIn } from './sealed-runtime.mjs';

// agy runs in agent-layer (layer.mjs) and is offered no MCP: CODA_ISOLATED_MCP carries only the Layer's file operations on the
// workspace, to the project machine's file server (files-provider.mjs).
const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback, CODA_ANTIGRAVITY_TEST_PROFILE: given,
  CODA_ANTIGRAVITY_TEST_LOGIN: token } = process.env;
if (!directory || !callback) throw new Error('缺少 Core 隔离运行时环境');
// Tests only (Core never sets them): the JSON file CODA_ANTIGRAVITY_TEST_PROFILE names is the Layer profile (layer.mjs layerPolicy)
// on top of the lending policy, as for a fake model: agy's env and settings, TCP redirects, TLS roots; the file
// CODA_ANTIGRAVITY_TEST_LOGIN names is the lender's login in place of the keychain or the CLI's token file, none of which is read.
const profile = given ? JSON.parse(await readFile(given, 'utf8')) : undefined;
const login = token ? async () => signIn(await readFile(token, 'utf8')) : undefined;
const stop = new AbortController(), { signal } = stop;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
// What its own stop (a signal it was sent) cuts short, as it starts or later, ends it as asked; anything else is reported.
const stopped = error => { if (!signal.aborted || error?.name !== 'AbortError') throw error; };
const native = await openRun({
  directory, stop, signal, executable: () => agyTool(), launch: (run, options) => startLayer(run, { ...options, profile, login }),
  forward: callbackForward(callback, signal),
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

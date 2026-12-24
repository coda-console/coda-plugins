import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { openIsolated } from '../friend-runtime.mjs';
import { forwardRequest } from './forward.mjs';
import { takeCandidates } from './lend.mjs';
import { layerUnready, lendProcess } from './layer.mjs';
import { linuxNative } from './linux.mjs';
import { prepareEntry } from './private.mjs';
import { agentPolicy } from './policy.mjs';

const candidates = takeCandidates();
try { agentPolicy(process.env, true); }
catch (error) { process.stderr.write(`${error.message}\n`); process.exit(1); }

const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback, CODA_PLUGIN_STATE: state } = process.env;
if (!directory || !callback || !state) throw new Error('缺少 Core 隔离运行时环境');
const stop = new AbortController(), { signal } = stop;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
const abortInput = () => process.stdin.destroy();
signal.addEventListener('abort', abortInput, { once: true });

let callbacks = 0;
const layout = await prepareEntry(directory);
process.chdir(layout.cwd);
// Claude Code runs in Nocturne where the session can (session.mjs chooseLayer), with the private HOME as its own.
const home = layout.env.HOME;
const layer = {
  linux: linuxNative(),
  unready: (signal, binding) => layerUnready(candidates, signal, process.env, binding, { directory }),
  spawn: (launch, onRunning, manifest, sha256, execRead) => lendProcess(launch, { manifest, callback, home, onRunning, directory, sha256, execRead }),
};
const native = await openIsolated({
  directory, layout, signal, stop, layer, idle: () => callbacks === 0,
  async forward({ server, method, headers, body }, requestSignal) {
    callbacks++;
    try {
      return await forwardRequest(server ? callback + '/' + server : callback, {
        method, headers, body, signal: AbortSignal.any([signal, requestSignal]),
      });
    } finally { callbacks--; }
  },
}, state);
const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
async function emit(message) {
  if (!process.stdout.write(JSON.stringify(message) + '\n')) await once(process.stdout, 'drain', { signal });
}
const input = async () => {
  for await (const message of stream.readable) {
    try { await native.send(message); }
    catch (error) {
      if (!error.rpcCode) throw error;
      if (Object.hasOwn(message, 'id'))
        await emit({ jsonrpc: '2.0', id: message.id, error: { code: error.rpcCode, message: error.message } });
    }
  }
};
try {
  await Promise.race([input(), (async () => {
    for await (const message of native.output) { await emit(message); native.emitted(message); }
  })()]);
} finally {
  stop.abort();
  await native.done;
}

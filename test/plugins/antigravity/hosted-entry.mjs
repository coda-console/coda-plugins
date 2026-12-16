// The lent adapter as Core's session host runs it (layer-snapshot.test.mjs `hosted`): agent/isolated-entry.mjs line for line but
// for what it runs, which is the test's (CODA_TEST_HOSTED): the Layer `layer` with `profile` and agy `agy`, and no project
// machine (no workspace mount, so the run skips the provider check as a catalog run does). With `fake`, a stand-in for the Layer
// process (fake-layer.mjs) is started in its place, as startLayer would start the Layer.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { startLayer } from '../../../plugins/antigravity/agent/layer.mjs';

const { CODA_ISOLATED_DIR: directory, CODA_TEST_HOSTED: given } = process.env;
const { agy, layer, profile, fake } = JSON.parse(given);
const spawnLayer = fake
  ? (_path, args, options) => spawn(process.execPath, [fake.script, JSON.stringify({ log: fake.log, answers: fake.answers }), ...args], options)
  : spawn;
const stop = new AbortController(), { signal } = stop;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
const stopped = error => { if (!signal.aborted || error?.name !== 'AbortError') throw error; };
const native = await openRun({
  directory, stop, signal, catalog: true, executable: async () => agy, forward: () => ({ status: 403, body: '' }),
  launch: (run, options) => startLayer(run, { ...options, layer, login: async () => '{}', profile, spawnLayer }),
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

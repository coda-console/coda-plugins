// The Core isolated entry (plugins/antigravity/agent/isolated-entry.mjs) with the clean room experiment off, as the release gate's
// comparison runs it on the offline fake model: the same openRun and the same launch of agy, given a fixture login and, as the
// plugin's real-agy test does (friend-runtime.test.mjs), the fake model's URL (`FIXTURE_MODEL_URL`) and an API key.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { openRun, start } from '../../../plugins/antigravity/friend-runtime.mjs';

const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback, FIXTURE_MODEL_URL: model } = process.env;
const agy = JSON.parse(process.env.CODA_TOOLS).agy;
const login = JSON.stringify({ token: { refresh_token: 'fixture-only' }, auth_method: 'oauth-personal' });
const stop = new AbortController(), { signal } = stop;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
const native = await openRun({
  directory, stop, signal, core: true, executable: () => agy,
  launch: run => start(run, { executable: () => agy, login: async () => login, spawnAgent(command, args, options) {
    writeFileSync(join(options.env.HOME, '.gemini', 'antigravity-cli', 'settings.json'), '{"modelProvider":"gemini"}');
    return spawn(command, args, { ...options, env: { ...options.env, GEMINI_API_KEY: 'fixture-only', GOOGLE_GEMINI_BASE_URL: model } });
  } }),
  async forward(payload, requestSignal) {
    const { server, headers, body } = JSON.parse(payload);
    const response = await fetch(server ? callback + '/' + server : callback, { method: 'POST', headers, body, signal: AbortSignal.any([signal, requestSignal]) });
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  },
});
async function emit(message) {
  if (!process.stdout.write(JSON.stringify(message) + '\n')) await once(process.stdout, 'drain', { signal });
}
const input = async () => {
  for await (const message of readFrames(Readable.toWeb(process.stdin), { maxBytes: 2 * 1024 * 1024 })) {
    try { await native.send(message); }
    catch (error) {
      if (!error.rpcCode) throw error;
      if (Object.hasOwn(message, 'id')) await emit({ jsonrpc: '2.0', id: message.id, error: { code: error.rpcCode, message: error.message, ...(error.failure ? { data: error.failure } : {}) } });
    }
  }
};
try {
  await Promise.race([input(), (async () => { for await (const message of native.output) await emit(message); })()]);
} catch (error) {
  if (!signal.aborted || error?.name !== 'AbortError') throw error;
} finally {
  stop.abort();
  process.stdin.destroy();
  await native.done;
}

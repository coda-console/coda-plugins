// Module hooks of observe-entry.mjs: friend-runtime.mjs as the entry imports it is the real module with its openRun wrapped, so that
// how each send of a prompt and the run's done settle is marked (`send`, `done`) to CODA_TEST_OBSERVE. Nothing else changes.
const RUNTIME = '/plugins/antigravity/friend-runtime.mjs';

export async function load(url, context, next) {
  if (!url.endsWith(RUNTIME)) return next(url, context);
  const real = JSON.stringify(`${url}?observed`);
  return { format: 'module', shortCircuit: true, source: `
import { appendFileSync } from 'node:fs';
import { openRun as open } from ${real};
export * from ${real};
const mark = what => appendFileSync(process.env.CODA_TEST_OBSERVE, JSON.stringify({ ...what, at: Date.now() }) + '\\n');
export async function openRun(options) {
  const native = await open(options);
  const { send } = native;
  native.send = async message => {
    if (message.method !== 'session/prompt') return send(message);
    try {
      const sent = await send(message);
      mark({ send: 'resolved' });
      return sent;
    } catch (error) {
      mark({ send: 'rejected', error: error.name });
      throw error;
    }
  };
  native.done.then(() => mark({ done: true }));
  return native;
}
` };
}

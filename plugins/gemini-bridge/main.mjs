import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { handler } from './bridge.mjs';

let subscription, current;
let pending = Promise.resolve();

function close() {
  if (!current) return;
  const { service, server } = current;
  current = undefined;
  service.dispose();
  server.close();
  server.closeAllConnections();
}

async function configure(coda, settings) {
  const port = settings['gemini-bridge.port'] ?? 3182;
  const enabled = settings['gemini-bridge.enabled'] === true;
  if (enabled && current?.port === port) return;
  close();
  if (!enabled) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('网页桥端口无效');

  const base = '/' + randomUUID() + '/v1';
  const server = createServer(handler(base, port));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + base;
    const service = coda.modelServices.registerLocal('openai', { url });
    current = { service, server, port };
  } catch (error) {
    server.close();
    throw error;
  }
}

export async function activate(coda) {
  await deactivate();
  let notified = false;
  subscription = coda.settings.onChange(settings => {
    notified = true;
    pending = pending.then(() => configure(coda, settings))
      .catch(error => console.error('Gemini Bridge 设置失败', error.message));
    return pending;
  });
  try {
    const settings = await coda.settings.get();
    if (!notified) pending = configure(coda, settings);
    await pending;
  } catch (error) {
    await deactivate();
    throw error;
  }
}

export async function deactivate() {
  subscription?.dispose();
  subscription = undefined;
  await pending.catch(() => {});
  pending = Promise.resolve();
  close();
}

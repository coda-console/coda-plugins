import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { supervise } from './supervise.mjs';
import { handler } from './bridge.mjs';
import { forgetInstallation } from './scripts/connection.mjs';
import { blackbox } from './scripts/blackbox.mjs';

let subscription, current, box, sweep;
let pending = Promise.resolve();

async function close() {
  if (!current) return;
  const { services, server, gateway } = current;
  current = undefined;
  for (const service of services) service.dispose();
  server.close();
  server.closeAllConnections();
  await gateway?.stop();
}

async function configure(coda, settings) {
  const managed = settings['gemini-bridge.managed'] === true;
  const port = managed ? 3182 : settings['gemini-bridge.port'] ?? 3182;
  const enabled = managed || settings['gemini-bridge.enabled'] === true;
  if (enabled && current?.port === port && Boolean(current.gateway) === managed) return;
  await close();
  // 插件换代也会调用 deactivate，只有明确关闭托管的设置才撤掉配对。
  if (!managed && coda.plugin?.state) await forgetInstallation(coda.plugin.state);
  if (!enabled) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('网页桥端口无效');

  const base = '/' + randomUUID() + '/v1';
  const gateway = managed ? supervise(coda, box?.add) : null;
  // 两个随机入口共用同一把忙锁，不能从直连 URL 推导机主入口。
  const ownerBase = managed ? '/webchat/' + randomUUID() + '/v1' : null;
  const server = createServer(handler(base, port, gateway, ownerBase, managed ? box : undefined));
  const services = [];
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    services.push(coda.modelServices.registerLocal('openai', { url: origin + base }));
    if (ownerBase) services.push(coda.modelServices.registerLocal('webchat', { url: origin + ownerBase }));
    current = { services, server, port, gateway };
  } catch (error) {
    for (const service of services) service.dispose();
    server.close();
    await gateway?.stop();
    throw error;
  }
}

export async function activate(coda) {
  await deactivate();
  if (coda.plugin?.state) {
    // 按期限淘汰与托管开关无关，插件在运行就要做。
    box = blackbox(coda.plugin.state);
    sweep = setInterval(box.prune, 60 * 60_000).unref();
  }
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
  await close();
  clearInterval(sweep);
  box = undefined;
}

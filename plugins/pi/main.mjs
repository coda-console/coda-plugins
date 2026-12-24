import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { WEB_ENTRY_FILE } from './agent/config-options.mjs';

const kind = 'coda/agent-runtime@1';
const probe = fileURLToPath(new URL('./agent/catalog-probe.mjs', import.meta.url));
const providers = fileURLToPath(new URL('./agent/providers.mjs', import.meta.url));
let stop;

// Pi 进程只拿到启动时的本机网页入口，会话进程又不能调插件。模块起的进程由宿主注入当下的服务：
// 在回环随机路径上交给 Pi，地址只写进插件状态目录。
async function serveWebEntry(coda) {
  const path = '/' + randomUUID();
  const server = createServer(async (req, res) => {
    if (req.url !== path) return res.writeHead(404).end();
    try {
      const child = await coda.spawn(process.execPath, [providers], {});
      child.stdin.end();
      child.stderr.resume();
      const [url] = await Promise.all([text(child.stdout), child.exited]);
      res.end(url);
    } catch { res.writeHead(503).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => { server.closeAllConnections(); server.close(); };
  try {
    await mkdir(coda.plugin.state, { recursive: true });
    await writeFile(join(coda.plugin.state, WEB_ENTRY_FILE), 'http://127.0.0.1:' + server.address().port + path, { mode: 0o600 });
  } catch (error) {
    close();
    throw error;
  }
  return close;
}

// coda.spawn supplies the current provider services and secret file references on every probe.
async function refresh(coda, compatibility) {
  const native = (await coda.list('coda/agent@1', { scope: 'local' }))
    .find(entry => entry.local && entry.plugin === 'coda' && entry.spec.plugin === 'pi' && entry.spec.agent === 'pi');
  if (!native || !['darwin', 'linux'].includes(process.platform)) {
    await coda.replace(kind, []);
    return;
  }
  const child = await coda.spawn(process.execPath, [probe], {});
  child.stdin.end();
  child.stderr.resume();
  const [output, { code }] = await Promise.all([text(child.stdout), child.exited]);
  if (code !== 0) throw new Error('Pi 运行时探测失败');
  const { installed, credentials, catalog, hasVision, models, defaultModel, efforts } = JSON.parse(output);
  const resource = { kind, key: 'local' };
  const base = {
    agent: 'pi', title: 'Pi', platform: process.platform, nativeAgent: native.id, isolated: true,
    models, defaultModel, efforts,
  };
  if (compatibility.baseOnly) return coda.put(resource, { spec: base });
  const spec = {
    ...base,
    capabilities: {
      isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
      modalities: { imageInput: hasVision, imageToolResult: hasVision }, residualMetaTools: [],
    },
    readiness: { installed, published: true, credentials, catalog },
  };
  try {
    return await coda.put(resource, { spec });
  } catch (error) {
    if (error?.code !== 'invalid_input') throw error;
    const record = await coda.put(resource, { spec: base });
    compatibility.baseOnly = true;
    return record;
  }
}

export async function activate(coda) {
  const compatibility = { baseOnly: false };
  const cleaning = new Map();
  let currentRecordId, admission, forget, subscription, pending, closeEntry;
  const matches = record => currentRecordId && record?.kind === kind && record.id === currentRecordId;
  async function publish() {
    currentRecordId = (await refresh(coda, compatibility))?.id;
  }
  function dispose() {
    closeEntry?.();
    forget?.dispose();
    admission?.dispose();
    subscription?.dispose();
    return pending;
  }

  try {
    if (coda.plugin?.state) closeEntry = await serveWebEntry(coda);
    admission = coda.protocols.register(kind, 'execution-grant', ({ record, caller, principal, authorizationId }) => {
      if (matches(record) && Array.isArray(principal) && principal[0] === 'backend' && caller?.machine
        && principal[1] === caller.machine && !caller.plugin && !caller.local && !caller.friend && !caller.delegatedFriend
        && caller.role !== 'client' && (authorizationId === null || authorizationId === currentRecordId))
        return { id: currentRecordId, from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER };
      return null;
    });
    forget = await coda.handle(kind, 'forget', async ({ participant } = {}, { record, caller } = {}) => {
      if (!matches(record) || !caller?.machine || caller.local || caller.friend || caller.delegatedFriend
        || caller.role === 'client' || (caller.device && caller.role !== 'backend')
        || (caller.plugin && (caller.plugin !== 'coda' || caller.role)))
        throw coda.error('forbidden', '隔离运行时调用方无权接入', { effects: 'none' });
      if (typeof participant !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(participant))
        throw coda.error('invalid_input', '隔离会话参与者无效', { effects: 'none' });

      const who = JSON.stringify(['core', caller.machine, currentRecordId]);
      const directory = coda.plugin?.state && join(coda.plugin.state, 'isolated-sessions',
        createHash('sha256').update(who).digest('hex'), participant);
      const key = directory || JSON.stringify([who, participant]);
      if (!cleaning.has(key)) cleaning.set(key, (async () => {
        await coda.isolated.stop({ runtime: currentRecordId, scope: who, participant });
        if (directory) await rm(directory, { recursive: true, force: true });
      })().finally(() => cleaning.delete(key)));
      await cleaning.get(key);
      return {};
    });
    pending = publish();
    subscription = coda.settings.onChange(() => {
      pending = pending.then(publish).catch(error => console.error(error.message));
      return pending;
    });
    await pending;
    stop = dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function deactivate() {
  await stop?.();
  stop = undefined;
}

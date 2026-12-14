import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

const kind = 'coda/agent-runtime@1';
const probe = fileURLToPath(new URL('./agent/catalog-probe.mjs', import.meta.url));
let stop;

// coda.spawn supplies the current provider services and secret file references on every probe.
async function refresh(coda, compatibility) {
  const native = (await coda.list('coda/agent@1', { scope: 'local' }))
    .find(entry => entry.local && entry.plugin === 'coda' && entry.spec.plugin === 'pi' && entry.spec.agent === 'pi');
  if (!native || !['darwin', 'linux'].includes(process.platform)) return coda.replace(kind, []);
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
    await coda.put(resource, { spec });
  } catch (error) {
    if (error?.code !== 'invalid_input') throw error;
    await coda.put(resource, { spec: base });
    compatibility.baseOnly = true;
  }
}

export async function activate(coda) {
  const compatibility = { baseOnly: false };
  let pending = refresh(coda, compatibility);
  const subscription = coda.settings.onChange(() => {
    pending = pending.then(() => refresh(coda, compatibility)).catch(error => console.error(error.message));
    return pending;
  });
  try { await pending; }
  catch (error) { subscription.dispose(); throw error; }
  stop = () => { subscription.dispose(); return pending; };
}

export async function deactivate() {
  await stop?.();
  stop = undefined;
}

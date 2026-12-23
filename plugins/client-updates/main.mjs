import { isDeepStrictEqual } from 'node:util';
import { Updates } from './updates.mjs';

const ref = { kind: 'client-updates/target@1', key: 'mac-preview' };
let stop;

export async function activate(coda, options) {
  if (process.platform !== 'darwin') return;
  const updates = new Updates(coda.plugin.state, options);
  let last, checked, timer, pending, stopped = false;
  async function refresh() {
    await updates.tick();
    const { current, next } = updates.read();
    const job = next ?? current;
    if (last && last.updatedAt === (job?.updatedAt ?? 0) && Date.now() - checked < 30000) return;
    const { installed } = await updates.status();
    const status = { name: 'Coda β', version: installed?.version ?? '', build: installed?.build ?? '',
      state: job?.state ?? '', reason: job?.reason ?? '', updatedAt: job?.updatedAt ?? 0 };
    if (!isDeepStrictEqual(status, last)) await coda.put(ref, { spec: status, status: {} });
    last = status;
    checked = Date.now();
  }
  function poll() {
    pending = refresh().catch(error => console.error('Coda β 更新失败', error)).finally(() => {
      if (!stopped) timer = setTimeout(poll, 1000);
    });
    return pending;
  }
  stop = async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
    updates.db.close();
  };
  await poll();
}

export async function deactivate() {
  await stop?.();
  stop = null;
}

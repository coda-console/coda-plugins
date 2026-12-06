import { tell } from '../lib/ipc.mjs';

// Only a fresh notification from app-server triggers a read. codex-acp can keep its last snapshot across turns.
let pending = false, again = false;
export async function codexQuotaUpdated({ rateLimits } = {}) {
  const state = process.env.CODA_PLUGIN_STATE;
  if (!state || ![rateLimits?.primary, rateLimits?.secondary].some(window => Number.isFinite(window?.usedPercent))) return;
  if (pending) { again = true; return; }
  pending = true;
  try {
    do {
      again = false;
      await tell(state, { op: 'refresh-quota' });
    } while (again);
  } finally { pending = false; }
}

export function refreshOnCodexQuota(source) {
  const before = '  notify(notification) {\n    const threadId = extractThreadId(notification);';
  if (source.split(before).length !== 2) throw new Error('codex-acp quota patch no longer matches the locked adapter');
  return `import { codexQuotaUpdated } from ${JSON.stringify(import.meta.url)};\n${source.replace(before,
    before.replace('\n', '\n    if (notification.method === "account/rateLimits/updated") void codexQuotaUpdated(notification.params);\n')).replace(/^#![^\n]*\n/, '')}`;
}

import { basename, isAbsolute } from 'node:path';
import policy from './layer-policy.json' with { type: 'json' };
import { agyTool } from '../scripts/agy.mjs';
import { readLogin } from './sealed-runtime.mjs';

const endpoints = ['daily-cloudcode-pa.googleapis.com:443', 'cloudcode-pa.googleapis.com:443', 'aicode.googleapis.com:443'];

export function layerConfig(settings = JSON.parse(process.env.CODA_PLUGIN_SETTINGS || '{}')) {
  const path = settings['antigravity.layerPath'] || '';
  return { path: isAbsolute(path) && basename(path) === 'manifest.json' ? path : '',
    sha256: (settings['antigravity.layerSha256'] || '').toLowerCase(), snapshot: settings['antigravity.idleSnapshot'] !== false };
}

export function antigravityAdapter({ source = agyTool(), login = readLogin, modelProxy, snapshot = true, catalog = false, profile } = {}) {
  const { executable, argv, env, view, exec } = policy;
  const descriptor = {
    schema: 'lend@1', name: 'Antigravity', requires: catalog ? ['credentials'] : ['credentials', 'workspace', 'idle-snapshot'],
    ...!catalog && { idleSnapshot: snapshot, exec },
    harness: { source, executable, argv, env: { ...env, ...profile?.env } },
    home: {
      directories: ['.gemini/config', '.gemini/antigravity-cli'],
      files: { '.gemini/antigravity-cli/settings.json': JSON.stringify({ disableTelemetry: true, ...profile?.settings }) },
      remove: ['.gemini/config/mcp_config.json'],
    },
    view,
    network: profile?.network ?? { tcpDefault: 'direct', tcp: modelProxy ? Object.fromEntries(endpoints.map(host => [host, modelProxy])) : {} },
    credentials: [{ id: 'agy-token', version: 'v1', path: '/workspace/view/home/.gemini/antigravity-cli/antigravity-oauth-token', format: 'json' }],
  };
  // agy answers session/prompt only at the end of the turn, tracked by lend.mjs.
  return { descriptor, readCredential: login, idle: () => !catalog && snapshot };
}

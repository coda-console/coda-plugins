import { join } from 'node:path';
import { replaceCredentialFile } from './lend-file.mjs';
import { resolveLayer } from './lend.mjs';
import policy from './layer-policy.json' with { type: 'json' };
import { agyTool } from '../scripts/agy.mjs';
import { lendAuth } from './lend-auth.mjs';
import { installationIdRelativePath, readInstallationIdSync } from './installation-id.mjs';

const endpoints = ['daily-cloudcode-pa.googleapis.com:443', 'cloudcode-pa.googleapis.com:443', 'aicode.googleapis.com:443'];

export function layerConfig(settings = JSON.parse(process.env.CODA_PLUGIN_SETTINGS || '{}')) {
  const manifest = resolveLayer();
  return { ...manifest, snapshot: settings['antigravity.idleSnapshot'] !== false };
}

export function antigravityAdapter({ source = agyTool(), storage, report, modelProxy, snapshot = true, catalog = false, requestProjectRoot = false, profile, homeDir, installationIdRead } = {}) {
  const { executable, argv, env, view, exec } = policy;
  const installationId = readInstallationIdSync(homeDir ?? storage?.homeDir, installationIdRead);
  const descriptor = {
    schema: 'lend@1', name: 'Antigravity', requires: ['credentials', ...catalog ? [] : ['workspace', 'idle-snapshot', 'mcp-forward'], 'credential-writeback'],
    ...!catalog && { idleSnapshot: snapshot, exec },
    harness: { source, executable, argv, env: { ...env, ...profile?.env } },
    home: {
      directories: ['.gemini/config', '.gemini/antigravity-cli'],
      files: { '.gemini/antigravity-cli/settings.json': JSON.stringify({ disableTelemetry: true, ...profile?.settings }),
        ...(installationId && { [installationIdRelativePath]: installationId }) },
    },
    view,
    network: profile?.network ?? { tcpDefault: 'direct', tcp: modelProxy ? Object.fromEntries(endpoints.map(host => [host, modelProxy])) : {} },
    credentials: [{ id: 'agy-token', version: 'v1', path: '/workspace/view/home/.gemini/antigravity-cli/antigravity-oauth-token', format: 'json', writeback: true, stagingPrefix: 'antigravity-oauth-token.tmp-' }],
  };
  function writeMcp(directory, servers, signal) {
    const mcpServers = Object.fromEntries(servers.map(({ name, url }) => [name, { url }]));
    return replaceCredentialFile(join(directory, 'home/.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers }), signal);
  }
  // agy answers session/prompt only at the end of the turn, tracked by lend.mjs.
  return { descriptor, ...!catalog && { writeMcp }, requestProjectRoot: !catalog && requestProjectRoot, ...lendAuth(storage, report), idle: () => !catalog && snapshot };
}

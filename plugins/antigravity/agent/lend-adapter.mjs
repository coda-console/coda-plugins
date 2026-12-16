// Not wired into isolated-entry. The existing policy is the source for agy's Darwin layout.
import policy from './layer-policy.json' with { type: 'json' };
import { agyTool } from '../scripts/agy.mjs';
import { readLogin } from './sealed-runtime.mjs';

const endpoints = ['daily-cloudcode-pa.googleapis.com:443', 'cloudcode-pa.googleapis.com:443', 'aicode.googleapis.com:443'];

export function antigravityAdapter({ source = agyTool(), login = readLogin, modelProxy, snapshot = true } = {}) {
  const { executable, argv, guest, exec } = policy;
  const env = Object.fromEntries([...guest.env, exec.path.env].map(entry => {
    const at = entry.indexOf('=');
    return [entry.slice(0, at), entry.slice(at + 1)];
  }));
  const descriptor = {
    schema: 'lend@1', name: 'Antigravity', requires: ['credentials', 'workspace', ...snapshot ? ['idle-snapshot'] : []],
    harness: { source, executable, argv, env },
    home: {
      directories: ['.gemini/config', '.gemini/antigravity-cli'],
      files: { '.gemini/antigravity-cli/settings.json': JSON.stringify(policy.settings) },
      remove: ['.gemini/config/mcp_config.json'],
    },
    view: { directories: policy.directories.filter(dir => !['home', 'tmp', 'bin'].includes(dir)), absent: guest.absent },
    // The runner supplies both prefix rules and the default.
    exec: { rules: exec.rules.filter(rule => rule.path).map(({ why, ...rule }) => rule), env: { inherit: exec.env.inherit } },
    network: { tcpDefault: guest.tcpDefault, tcp: modelProxy ? Object.fromEntries(endpoints.map(host => [host, modelProxy])) : {} },
    credentials: [{ id: 'agy-token', version: 'v1', path: '/workspace/view/' + policy.token, format: 'json' }],
  };
  // agy answers session/prompt only at the end of the turn, tracked by lend.mjs.
  return { descriptor, readCredential: login, idle: () => snapshot };
}

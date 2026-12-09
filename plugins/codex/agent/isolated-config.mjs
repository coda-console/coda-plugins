import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const DEFAULT_MODEL = 'gpt-6.2-sol';
export function requireDarwin(platform = process.platform) {
  if (platform !== 'darwin')
    throw Object.assign(new Error('隔离 Codex 仅支持 macOS sandbox-exec'), { code: 'forbidden' });
}

const disabledFeatures = [
  'shell_tool', 'view_image', 'code_mode', 'code_mode_only', 'js_repl', 'tool_search', 'apps', 'plugins',
  'goals', 'sleep_tool', 'current_time_reminder', 'image_generation', 'request_permissions_tool',
  'web_search_request', 'multi_agent', 'multi_agent_v2', 'shell_snapshot', 'memories',
  'skill_mcp_dependency_install', 'default_mode_request_user_input', 'enable_mcp_apps',
];

export const isolatedConfig = catalog => ({
  model_catalog_json: catalog,
  web_search: 'disabled',
  approval_policy: 'never',
  sandbox_mode: 'read-only',
  project_root_markers: [],
  cli_auth_credentials_store: 'file',
  check_for_update_on_startup: false,
  agents: { enabled: false },
  tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
  features: Object.fromEntries(disabledFeatures.map(name => [name, false])),
});

// The speeds Codex's own model offers besides the standard one, as its native catalog and the account's model list name them.
const SPEEDS = [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
  { id: 'ultrafast', name: 'Ultrafast', description: 'Highest speed, increased usage' }];

// ModelInfo for the locked CLI 0.172.0. Only the model name comes from provider discovery; only Codex's own model has speeds.
export function isolatedCatalog(models) {
  return { models: [DEFAULT_MODEL, ...new Set(models.filter(model => model !== DEFAULT_MODEL))].map((slug, priority) => ({
    slug, priority, base_instructions: 'Use the available MCP tools when needed to answer the user.', display_name: slug, description: '', visibility: priority === 0 ? 'list' : 'hide',
    supported_in_api: true, input_modalities: ['text', 'image'], default_reasoning_level: 'medium',
    supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'].map(effort => ({ effort, description: effort })),
    default_service_tier: null, service_tiers: slug === DEFAULT_MODEL ? SPEEDS : [],
    shell_type: 'disabled', apply_patch_tool_type: null, tool_mode: 'direct', experimental_supported_tools: [],
    supports_search_tool: false, multi_agent_version: 'disabled', node_repl_disabled: true,
    include_apps_usage_instructions: false, support_verbosity: false,
    truncation_policy: { mode: 'tokens', limit: 10_000 }, context_window: 128_000,
  })) };
}

const cliArgs = (config, parent = []) => Object.entries(config).flatMap(([key, value]) => {
  const path = [...parent, key];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? cliArgs(value, path) : ['-c', path.join('.') + '=' + JSON.stringify(value)];
});

export function nativeCodex() {
  requireDarwin();
  const { arch } = process;
  const target = { arm64: 'aarch64-apple-darwin', x64: 'x86_64-apple-darwin' }[arch];
  const resolve = createRequire(import.meta.resolve('@openai/codex/bin/codex.js')).resolve;
  return realpathSync(join(dirname(resolve(`@openai/codex-darwin-${arch}/package.json`)), 'vendor', target, 'bin', 'codex'));
}

// The executable allowlist is the native binary itself. No Node loader, shell or project root is granted to Codex.
// TLS is verified against the system's CA bundle file (`SSL_CERT_FILE`): the system verifier would need securityd, and with it the keychain.
export function sandboxCommand({ executable, root, config, endpoints }) {
  requireDarwin();
  const home = join(root, 'home'), tmp = join(root, 'tmp'), cwd = join(root, 'workspace');
  const hosts = [...new Set(endpoints.map(endpoint => {
    const url = new URL(endpoint);
    const host = url.hostname === '127.0.0.1' || url.hostname === 'localhost' ? 'localhost' : '*';
    return host + ':' + (url.port || (url.protocol === 'https:' ? '443' : '80'));
  }))];
  const profile = [
    '(version 1)',
    '(deny default)',
    '(import "system.sb")',
    '(deny file-write-create (subpath "/cores"))',
    '(deny file-read* file-write* (subpath "/System/Volumes/Data"))',
    '(allow process-exec file-read* file-map-executable (literal (param "CLI")))',
    '(allow file-read-metadata (path-ancestors (param "HOME_DIR")) (path-ancestors (param "CLI")))',
    '(allow file-read* (literal (param "CATALOG")) (subpath (param "CWD")))',
    '(allow file-read* file-write* (subpath (param "HOME_DIR")) (subpath (param "TMP_DIR")))',
    '(allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/private/etc/ssl/cert.pem"))',
    '(allow mach-lookup (global-name "com.apple.mDNSResponder"))',
    '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
    ...hosts.map(host => `(allow network-outbound (remote tcp ${JSON.stringify(host)}))`),
  ].join('\n');
  const params = { CLI: executable, CATALOG: config.model_catalog_json, CWD: cwd, HOME_DIR: home, TMP_DIR: tmp };
  const args = [...Object.entries(params).flatMap(([key, value]) => ['-D', key + '=' + value]),
    '-p', profile, executable, 'app-server', ...cliArgs(config)];
  return { command: '/usr/bin/sandbox-exec', args, cwd, env: { HOME: home, CODEX_HOME: home, TMPDIR: tmp,
    PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', SSL_CERT_FILE: '/private/etc/ssl/cert.pem' } };
}

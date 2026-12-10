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

// ModelInfo for the locked CLI 0.172.0. Only the model name comes from provider discovery.
export function isolatedCatalog(models) {
  return { models: [DEFAULT_MODEL, ...new Set(models.filter(model => model !== DEFAULT_MODEL))].map((slug, priority) => ({
    slug, priority, base_instructions: 'Use the available MCP tools when needed to answer the user.', display_name: slug, description: '', visibility: priority === 0 ? 'list' : 'hide',
    supported_in_api: true, input_modalities: ['text', 'image'], default_reasoning_level: 'medium',
    supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'].map(effort => ({ effort, description: effort })),
    shell_type: 'disabled', apply_patch_tool_type: null, tool_mode: 'direct', experimental_supported_tools: [],
    supports_search_tool: false, multi_agent_version: 'disabled', node_repl_disabled: true,
    include_apps_usage_instructions: false, support_verbosity: false,
    truncation_policy: { mode: 'tokens', limit: 10_000 }, context_window: 128_000,
  })) };
}

// The packaged runtime (packaged-entry.mjs): the isolated configuration, with no project documents (AGENTS.md and the like) and
// no Skills, not even the CLI's own.
export const packagedConfig = catalog => ({ ...isolatedConfig(catalog),
  skills: { bundled: { enabled: false }, include_instructions: false }, project_doc_max_bytes: 0 });

// The speeds this machine's Codex account offers on a model, which the locked CLI's own snapshot may lag behind (an Ultrafast tier
// it does not know of yet): from `${CODEX_HOME:-~/.codex}/models_cache.json` (`cached`, as Codex last fetched it for the account),
// by slug, only `service_tiers` (ServiceTier: `id`, `name`, `description`, each a string) and `additional_speed_tiers` (strings),
// each when it is a non-empty list of valid entries, and nothing else of the cached model. Anything else, or no cache, is no speeds.
const isString = value => typeof value === 'string';
function cachedSpeeds(cached) {
  const speeds = new Map();
  if (!Array.isArray(cached?.models)) return speeds;
  for (const model of cached.models) {
    if (!isString(model?.slug) || speeds.has(model.slug)) continue;
    const seen = new Set(), speed = {};
    const tiers = Array.isArray(model.service_tiers) ? model.service_tiers.filter(tier => tier !== null && typeof tier === 'object'
      && isString(tier.id) && tier.id && isString(tier.name) && isString(tier.description) && !seen.has(tier.id) && seen.add(tier.id))
      .map(({ id, name, description }) => ({ id, name, description })) : [];
    if (tiers.length) speed.service_tiers = tiers;
    const extra = model.additional_speed_tiers;
    if (Array.isArray(extra) && extra.length && extra.every(tier => isString(tier) && tier)) speed.additional_speed_tiers = [...new Set(extra)];
    speeds.set(model.slug, speed);
  }
  return speeds;
}

// The packaged catalog: each of the locked CLI's own models as it declares itself (`codex debug models --bundled`), its reasoning levels
// and default included, and its speeds as this machine's account has them (`cached`, models_cache.json, cachedSpeeds), with every
// native tool taken away and Codex's coding-agent prompt replaced, last, so that nothing cached can give any back; the model services'
// models, unknown to the CLI, as the isolated catalog has them.
export function packagedCatalog(bundled, served, cached = null) {
  const speeds = cachedSpeeds(cached);
  const own = bundled.models.map(model => ({ ...model, ...speeds.get(model.slug),
    base_instructions: 'Use the available tools when needed to answer the user.', model_messages: null,
    shell_type: 'disabled', apply_patch_tool_type: null, tool_mode: 'direct', experimental_supported_tools: [],
    supports_search_tool: false, multi_agent_version: 'disabled', node_repl_disabled: true,
    include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false }));
  const slugs = new Set(own.map(model => model.slug)), after = Math.max(0, ...own.map(model => model.priority)) + 1;
  return { models: [...own, ...isolatedCatalog(served).models.filter(model => !slugs.has(model.slug))
    .map((model, index) => ({ ...model, priority: after + index }))] };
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
// `args` default to the app-server with `config`; the packaged runtime also reads the CLI's model catalog this way.
export function sandboxCommand({ executable, root, config, endpoints, args: run = ['app-server', ...cliArgs(config)] }) {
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
    '(allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf"))',
    '(allow mach-lookup (global-name "com.apple.mDNSResponder"))',
    '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
    ...hosts.map(host => `(allow network-outbound (remote tcp ${JSON.stringify(host)}))`),
  ].join('\n');
  const params = { CLI: executable, CATALOG: config.model_catalog_json, CWD: cwd, HOME_DIR: home, TMP_DIR: tmp };
  const args = [...Object.entries(params).flatMap(([key, value]) => ['-D', key + '=' + value]),
    '-p', profile, executable, ...run];
  return { command: '/usr/bin/sandbox-exec', args, cwd, env: { HOME: home, CODEX_HOME: home, TMPDIR: tmp,
    PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' } };
}

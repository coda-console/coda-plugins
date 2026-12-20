import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Both lending paths expose only the session's tools, never the lender's account extensions.
const disabledFeatures = [
  // Direct tool calls only, without alternate interpreters or tool discovery.
  'code_mode', 'code_mode_only', 'js_repl', 'tool_search',
  // Do not sync the account's apps or install its remote plugins.
  'apps', 'plugins',
  // ACP owns turn lifetime and approval. No autonomous goals, timers, generation or web services.
  'goals', 'sleep_tool', 'current_time_reminder', 'image_generation', 'request_permissions_tool',
  'web_search_request',
  // Keep one agent, no shell snapshot (the project machine cannot read guest HOME), no persistent memories.
  'multi_agent', 'multi_agent_v2', 'shell_snapshot', 'memories',
  // Send the current tool table each turn, including on Responses Lite, without retaining stale MCP declarations in history.
  'incremental_tools', 'incremental_tools_legacy', 'incremental_tools_legacy_gcp',
  // No implicit MCP installs, CLI questions or account apps via MCP.
  'skill_mcp_dependency_install', 'default_mode_request_user_input', 'enable_mcp_apps',
];

export const borrowedConfig = (catalog, sealed = false) => ({
  ...catalog && { model_catalog_json: catalog }, // Resolve models locally, including on a cold ChatGPT login.
  web_search: 'disabled', // No provider-side search outside the session's tools.
  // Only sealed has no native tools or approval flow. Nocturne uses ACP modes and the project mount.
  ...sealed && { approval_policy: 'never', sandbox_mode: 'read-only', include_permissions_instructions: false },
  // Ignore project instructions and configuration discovery. Only the host renewal process uses file storage.
  project_doc_max_bytes: 0,
  project_root_markers: [],
  cli_auth_credentials_store: 'file',
  check_for_update_on_startup: false, // The plugin pins the CLI.
  // ACP supplies the agent, instructions and interaction instead of CLI agents, skills and planning UI.
  agents: { enabled: false },
  skills: { bundled: { enabled: false }, include_instructions: false },
  tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
  features: {
    // Sealed can only use MCP. Nocturne needs native commands and image reads on the project machine.
    ...sealed && { shell_tool: false, view_image: false },
    ...Object.fromEntries(disabledFeatures.map(name => [name, false])),
  },
});

export const packagedConfig = catalog => ({ ...borrowedConfig(catalog, true) });
export const isolatedConfig = catalog => ({ ...packagedConfig(catalog), include_environment_context: false });

const installationIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const MAX_INSTALLATION_ID_BYTES = 4096;
export function copyNativeInstallationId(root, host = process.env) {
  const source = join(host.CODEX_HOME || join(host.HOME || homedir(), '.codex'), 'installation_id');
  try {
    const info = lstatSync(source);
    if (!info.isFile() || info.size > MAX_INSTALLATION_ID_BYTES) throw new Error('invalid native Codex installation id');
    const id = readFileSync(source, 'utf8').trim();
    if (!installationIdPattern.test(id)) throw new Error('invalid native Codex installation id');
    writeFileSync(join(root, 'home', 'installation_id'), id + '\n', { mode: 0o644 });
  } catch (error) {
    if (error.code !== 'ENOENT') process.stderr.write('Codex 原生安装标识不可读，跳过借用身份同步\n');
  }
}

// ModelInfo for the locked CLI. Only the model name comes from provider discovery.
function servedModel(slug, priority) {
  return { slug, priority, base_instructions: 'Use the available MCP tools when needed to answer the user.', display_name: slug, description: '', visibility: 'hide',
    supported_in_api: true, input_modalities: ['text', 'image'], default_reasoning_level: 'medium',
    supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'].map(effort => ({ effort, description: effort })),
    shell_type: 'disabled', apply_patch_tool_type: null, tool_mode: 'direct', experimental_supported_tools: [],
    supports_search_tool: false, multi_agent_version: 'disabled', node_repl_disabled: true,
    include_apps_usage_instructions: false, support_verbosity: false,
    truncation_policy: { mode: 'tokens', limit: 10_000 }, context_window: 128_000,
  };
}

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

// Override bundled code_mode_only models too. Only sealed strips the native shell and patch metadata.
export function borrowedModels(bundled, sealed = false, speeds) {
  return bundled.models.map(model => ({ ...model, ...speeds?.get(model.slug),
    base_instructions: 'Use the available tools when needed to answer the user.', model_messages: null,
    ...sealed && { shell_type: 'disabled', apply_patch_tool_type: null }, tool_mode: 'direct', experimental_supported_tools: [],
    supports_search_tool: false, multi_agent_version: 'disabled', node_repl_disabled: true,
    include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false }));
}

// The packaged catalog: each of the locked CLI's own models as it declares itself (`codex debug models --bundled`), its reasoning levels
// and default included, and its speeds as this machine's account has them (`cached`, models_cache.json, cachedSpeeds), with every
// native tool taken away and Codex's coding-agent prompt replaced, last, so that nothing cached can give any back; the model services'
// models, unknown to the CLI, have only the metadata needed to serve them.
export function packagedCatalog(bundled, served, cached = null) {
  const speeds = cachedSpeeds(cached);
  const own = borrowedModels(bundled, true, speeds);
  const slugs = new Set(own.map(model => model.slug)), after = Math.max(0, ...own.map(model => model.priority)) + 1;
  return { models: [...own, ...[...new Set(served)].filter(slug => !slugs.has(slug))
    .map((slug, index) => servedModel(slug, after + index))] };
}

export const cliArgs = (config, parent = []) => Object.entries(config).flatMap(([key, value]) => {
  const path = [...parent, key];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? cliArgs(value, path) : ['-c', path.join('.') + '=' + JSON.stringify(value)];
});

// The native targets shipped by the locked CLI's bin/codex.js for macOS and Linux.
const targets = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
};
export function nativeCodex(platform = process.platform, arch = process.arch,
  resolve = createRequire(import.meta.resolve('@openai/codex/bin/codex.js')).resolve) {
  const name = `${platform}-${arch}`, target = targets[name];
  if (!target) throw new Error(`隔离 Codex 不支持此平台：${name}`);
  return realpathSync(join(dirname(resolve(`@openai/codex-${name}/package.json`)), 'vendor', target, 'bin', 'codex'));
}

export const networkEnv = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'];

// Use the same private directories and environment for the app-server, catalog probe and OAuth renewal.
export function isolatedCommand({ executable, root, config, args = ['app-server', ...cliArgs(config)], host = process.env }) {
  const home = join(root, 'home');
  return { command: executable, args, cwd: join(root, 'workspace'), env: {
    HOME: home, CODEX_HOME: home, TMPDIR: join(root, 'tmp'),
    PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
    ...Object.fromEntries(networkEnv.filter(name => host[name] !== undefined).map(name => [name, host[name]])),
  } };
}

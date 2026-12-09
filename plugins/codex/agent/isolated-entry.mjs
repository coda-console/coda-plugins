// Only the isolated runtime starts this adapter. Every startCodexConnection, including provider replacement,
// launches the native CLI through the same Seatbelt profile and locked catalog (sealed-adapter.mjs).
import { mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { DEFAULT_MODEL, isolatedCatalog, isolatedConfig, nativeCodex, requireDarwin, sandboxCommand } from './isolated-config.mjs';
import { reportedCodexFailures } from './errors.mjs';
import { instructedCodexThreads } from './instructions.mjs';
import { manualCodexApproval } from './manual-mode.mjs';
import { codexOptionsAsShown } from './options.mjs';
import { reverseTools } from './isolated-tools.mjs';
import { sealRuntime, sealedCodexAdapter } from './sealed-adapter.mjs';
import { countedCodexUsage } from './usage.mjs';

requireDarwin();
const [root, router] = process.argv.slice(2);
for (const name of ['home', 'tmp']) mkdirSync(join(root, name), { recursive: true, mode: 0o700 });
delete process.env.CODA_PLUGIN_STATE;
delete process.env.CODEX_PATH;
delete process.env.DEFAULT_AUTH_REQUEST;
delete process.env.ACP_DEBUG;
delete process.env.APP_SERVER_LOGS;
process.env.INITIAL_AGENT_MODE = 'read-only';
const { services, servedCodexModels } = await import('./providers.mjs');
const discovered = await services.list();
const catalog = join(root, 'model-catalog.json');
const entries = isolatedCatalog(discovered.map(model => model.model));
writeFileSync(catalog, JSON.stringify(entries), { mode: 0o600 });
const config = isolatedConfig(catalog);
const first = services.services[0];
const baseUrl = first?.url ?? 'https://api.openai.com/v1';
const token = first ? first.key : process.env.OPENAI_API_KEY;
// The locked CLI binds the provider ID to the transcript. Route all approved services through
// the same slot so provider replacement can resume it with exactly the same catalog.
const slot = 'custom-gateway';
const base = { name: first?.title ?? 'OpenAI', base_url: baseUrl, wire_api: 'responses', requires_openai_auth: false };
const provider = { model_provider: slot, model_providers: { [slot]: base } };
const plan = sandboxCommand({ executable: nativeCodex(), root, config: { ...config, ...provider, model: DEFAULT_MODEL },
  endpoints: [baseUrl, ...services.services.map(service => service.url)] });
const defaultProvider = { ...base, ...(token && { http_headers: { Authorization: 'Bearer ' + token } }) };
process.env.HOME = plan.env.HOME;
process.env.CODEX_HOME = plan.env.CODEX_HOME;
process.env.TMPDIR = plan.env.TMPDIR;
process.env.CODEX_CONFIG = JSON.stringify({ ...config, ...provider, model_providers: { [slot]: defaultProvider } });
process.env.MODEL_PROVIDER = slot;

sealRuntime({ launch: plan, workspace: join(root, 'workspace'), tools: reverseTools(root, router),
  models: new Set(entries.models.map(model => model.slug)) });

const adapter = import.meta.resolve('@agentclientprotocol/codex-acp');
registerHooks({ load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (url !== adapter) return loaded;
  let source = Buffer.from(loaded.source).toString('utf8');
  for (const patch of [servedCodexModels, instructedCodexThreads, manualCodexApproval, codexOptionsAsShown, countedCodexUsage, reportedCodexFailures])
    source = patch(source);
  return { ...loaded, source: sealedCodexAdapter(source) };
} });
void import(adapter).catch(error => { console.error(error.message); process.exit(1); });

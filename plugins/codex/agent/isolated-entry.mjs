// Only the isolated runtime starts this adapter, for a friend's borrowing or a packaged session (packaged-entry.mjs). Every
// startCodexConnection, including provider replacement, launches the native CLI through the same Seatbelt profile and locked catalog.
import { mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODEL, isolatedCatalog, isolatedConfig, nativeCodex, requireDarwin, sandboxCommand } from './isolated-config.mjs';
import { reportedCodexFailures } from './errors.mjs';
import { instructedCodexThreads } from './instructions.mjs';
import { manualCodexApproval } from './manual-mode.mjs';
import { codexOptionsAsShown } from './options.mjs';
import { reverseTools } from './isolated-tools.mjs';
import { countedCodexUsage } from './usage.mjs';
import { agentPolicy } from './policy.mjs';

requireDarwin();
const [root, router] = process.argv.slice(2);
const packaged = agentPolicy(process.env) === 'packaged', host = { ...process.env };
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
// A packaged session with no model service chosen goes out on Codex's own provider, signed in to this machine's Codex
// account: the account bridge hands the sandboxed CLI that account's tokens (packaged-auth.mjs).
const signedIn = packaged && !first;
const baseUrl = first?.url ?? (signedIn ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com/v1');
const token = first ? first.key : process.env.OPENAI_API_KEY;
// The locked CLI binds the provider ID to the transcript. Route all approved services through
// the same slot so provider replacement can resume it with exactly the same catalog.
const slot = 'custom-gateway';
const base = { name: first?.title ?? 'OpenAI', base_url: baseUrl, wire_api: 'responses', requires_openai_auth: false };
const provider = signedIn ? {} : { model_provider: slot, model_providers: { [slot]: base } };
const plan = sandboxCommand({ executable: nativeCodex(), root, config: { ...config, ...provider, model: DEFAULT_MODEL },
  endpoints: [baseUrl, ...services.services.map(service => service.url)] });
const defaultProvider = { ...base, ...(token && { http_headers: { Authorization: 'Bearer ' + token } }) };
process.env.HOME = plan.env.HOME;
process.env.CODEX_HOME = plan.env.CODEX_HOME;
process.env.TMPDIR = plan.env.TMPDIR;
process.env.CODEX_CONFIG = JSON.stringify(signedIn ? config : { ...config, ...provider, model_providers: { [slot]: defaultProvider } });
if (signedIn) delete process.env.MODEL_PROVIDER;
else process.env.MODEL_PROVIDER = slot;

export const isolatedLaunch = signedIn ? { command: process.execPath, args: [fileURLToPath(new URL('./packaged-auth.mjs', import.meta.url))],
  cwd: plan.cwd, env: { ...host, CODA_PACKAGED_LAUNCH: JSON.stringify(plan) } } : plan;
// A friend's resumed session must keep every tool it was given; a packaged one is resumed with what the host gives now.
export const isolatedTools = reverseTools(root, router, { refuseChanged: !packaged });
const knownModels = new Set(entries.models.map(model => model.slug));
export function lockedModel(model) {
  if (!knownModels.has(model)) throw new Error('模型不在隔离 Codex 目录中');
  return model;
}

const adapter = import.meta.resolve('@agentclientprotocol/codex-acp');
const patches = [
  [`  const spawnEnv = env ?? process.env;
  let codex;
  if (codexPath) {
    codex = process.platform === "win32" ? spawn(\`"\${codexPath}" app-server\`, { shell: true, env: spawnEnv }) : spawn(codexPath, ["app-server"], { env: spawnEnv });
  } else {
    const bundledCodexPath = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");
    codex = spawn(process.execPath, [bundledCodexPath, "app-server"], { env: spawnEnv });
  }`, `  const { command, args, cwd, env: safeEnv } = isolatedLaunch;
  const codex = spawn(command, args, { cwd, env: safeEnv });
  codex.on("error", () => process.exit(1));`],
  [`      model: codaServices.wire(modelId.model),`, `      model: lockedModel(codaServices.wire(modelId.model)),`],
  [`      model: modelId.model,
      reasoning_effort: modelId.effort,`, `      model: lockedModel(codaServices.wire(modelId.model)),
      reasoning_effort: modelId.effort,`],
  ['    const command = this.parseCommand(prompt);', '    const command = null;'],
  [`      if (sessionState.titleGen) {
        const promptText = params.prompt.filter((b) => b.type === "text").map((b) => b.text).join(" ").trim();
        sessionState.titleGen.onTurnCompleted(promptText);
      }`, ''],
  [`      approvalPolicy: agentMode.approvalPolicy,
      approvalsReviewer: agentMode.approvalsReviewer,
      sandboxPolicy: addAdditionalDirectoriesToSandboxPolicy(agentMode.sandboxPolicy, additionalDirectories),`, `      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "readOnly" },`],
  ['  connection.listen();\n  codex.on("exit"', `  connection.onRequest("item/tool/call", (params, token) => isolatedTools.call(params, token));
  connection.listen();
  codex.on("exit"`],
  ['  async sendRequest(request) {', `  async sendRequest(request) {
    if (request.method === "thread/start" || request.method === "thread/resume") {
      return isolatedTools.thread(request.params, request.method === "thread/resume",
        params => this.connection.sendRequest(request.method, params));
    }`],
];
registerHooks({ load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (url !== adapter) return loaded;
  let source = Buffer.from(loaded.source).toString('utf8');
  for (const patch of [servedCodexModels, instructedCodexThreads, manualCodexApproval, codexOptionsAsShown, countedCodexUsage, reportedCodexFailures])
    source = patch(source);
  for (const [before, after] of patches) {
    if (source.split(before).length !== 2) throw new Error('codex-acp isolated patch no longer matches the locked adapter');
    source = source.replace(before, after);
  }
  return { ...loaded, source: `import { isolatedLaunch, isolatedTools, lockedModel } from ${JSON.stringify(import.meta.url)};\n${source}` };
} });
void import(adapter).catch(error => { console.error(error.message); process.exit(1); });

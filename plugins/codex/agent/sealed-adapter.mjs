// The locked codex-acp as both sealed runtimes run it, the friends' isolated one (isolated-entry.mjs) and the packaged one
// (packaged-entry.mjs): its app-server is the native CLI with a private launch environment (`launch`), its tools are the runtime's dynamic tools
// (`tools`), its models those of the locked catalog (`models`); every thread opens in the empty workspace and every thread and turn
// is read-only and never asks, whatever mode codex-acp is in; no slash command, generated title, Skills refresh or host file read
// to show a change. A runtime gives what is its own with `sealRuntime`: `ready(connection, request)`, awaited before anything but
// `initialize` is asked of an app-server, `refresh(connection, params)`, which answers the app-server's token renewals, and
// `opensSignedOut`, whether sessions open and are listed with no account signed in (codex-acp's own check skipped). A thread is
// opened with `tools.thread(params, resume, send, restored)`, `restored` when codex-acp resumes a session it has open on the
// app-server it restarted for a model provider, not for an opening of the host's. Fails loudly once the locked adapter changes.
import { AsyncLocalStorage } from 'node:async_hooks';

const runtime = {}, restoring = new AsyncLocalStorage();
export const sealRuntime = given => { Object.assign(runtime, given); };

// What the patched adapter calls (the import its source is given).
export const codaSealed = {
  get launch() { return runtime.launch; },
  get opensSignedOut() { return runtime.opensSignedOut; },
  connected(connection) {
    connection.onRequest('item/tool/call', (params, token) => runtime.tools.call(params, token));
    if (runtime.refresh) connection.onRequest('account/chatgptAuthTokens/refresh', params => runtime.refresh(connection, params));
  },
  async request(connection, request) {
    if (request.method !== 'initialize') await runtime.ready?.(connection, request);
    const { method, params } = request;
    if (method === 'thread/start' || method === 'thread/resume')
      return { method, params: { ...params, cwd: runtime.workspace, approvalPolicy: 'never', sandbox: 'read-only' } };
    if (method === 'turn/start')
      return { method, params: { ...params, approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' } } };
    return request;
  },
  thread({ method, params }, send) { return runtime.tools.thread(params, method === 'thread/resume', send, restoring.getStore() === true); },
  restoring(work) { return restoring.run(true, work); },
  model(model) {
    if (!runtime.models.has(model)) throw new Error('模型不在锁定的 Codex 模型目录中');
    return model;
  },
};

const patches = [
  [`  const spawnEnv = env ?? process.env;
  let codex;
  if (codexPath) {
    codex = process.platform === "win32" ? spawn(\`"\${codexPath}" app-server\`, { shell: true, env: spawnEnv }) : spawn(codexPath, ["app-server"], { env: spawnEnv });
  } else {
    const bundledCodexPath = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");
    codex = spawn(process.execPath, [bundledCodexPath, "app-server"], { env: spawnEnv });
  }`, `  const { command, args, cwd, env: sealedEnv } = codaSealed.launch;
  const codex = spawn(command, args, { cwd, env: sealedEnv });
  codex.on("error", () => process.exit(1));`],
  ['  connection.listen();\n  codex.on("exit"', '  codaSealed.connected(connection);\n  connection.listen();\n  codex.on("exit"'],
  ['  async sendRequest(request) {', `  async sendRequest(request) {
    request = await codaSealed.request(this.connection, request);
    if (request.method === "thread/start" || request.method === "thread/resume") {
      return codaSealed.thread(request, params => this.connection.sendRequest(request.method, params));
    }`],
  // Model services' models are named as their service names them (providers.mjs, applied before).
  ['      model: codaServices.wire(modelId.model),', '      model: codaSealed.model(codaServices.wire(modelId.model)),'],
  [`      model: modelId.model,
      reasoning_effort: modelId.effort,`, `      model: codaSealed.model(codaServices.wire(modelId.model)),
      reasoning_effort: modelId.effort,`],
  [`          await replacement.resumeSession({
            sessionId: session.sessionId,
            cwd: session.cwd,
            additionalDirectories: session.additionalDirectories,
            mcpServers: session.mcpServers ?? []
          });`, `          await codaSealed.restoring(() => replacement.resumeSession({
            sessionId: session.sessionId,
            cwd: session.cwd,
            additionalDirectories: session.additionalDirectories,
            mcpServers: session.mcpServers ?? []
          }));`],
  ['    const command = this.parseCommand(prompt);', '    const command = null;'],
  ['  async checkAuthorization() {\n', '  async checkAuthorization() {\n    if (codaSealed.opensSignedOut) return;\n'],
  ['  async refreshSkills(cwd, additionalRoots) {\n', '  async refreshSkills(cwd, additionalRoots) {\n    return;\n'],
  [`      if (sessionState.titleGen) {
        const promptText = params.prompt.filter((b) => b.type === "text").map((b) => b.text).join(" ").trim();
        sessionState.titleGen.onTurnCompleted(promptText);
      }`, ''],
  ['  return await readFile(filePath, { encoding: "utf8" }).catch(() => null);', '  return null;'],
];
export function sealedCodexAdapter(source) {
  for (const [before, after] of patches) {
    if (source.split(before).length !== 2) throw new Error('codex-acp sealed patch no longer matches the locked adapter');
    source = source.replace(before, () => after);
  }
  return `import { codaSealed } from ${JSON.stringify(import.meta.url)};\n${source}`;
}

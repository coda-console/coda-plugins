// The locked codex-acp as both sealed runtimes run it (sealed-entry.mjs): its app-server is the native CLI with a private launch environment (`launch`), its MCP servers are supplied by the runtime
// (`tools`), its models those of the locked catalog (`models`); every thread opens in the empty workspace and every thread and turn
// is read-only and never asks, whatever mode codex-acp is in; no slash command, generated title, Skills refresh or host file read
// to show a change. A runtime gives what is its own with `sealRuntime`: `ready(connection, request)`, awaited before anything but
// `initialize` is asked of an app-server, `refresh(connection, params)`, which answers the app-server's token renewals, and
// `opensSignedOut`, whether sessions open and are listed with no account signed in (codex-acp's own check skipped). A thread is
// opened with native MCP unless its history has a dynamic tool manifest. `restored` marks a resume on a replacement app-server
// after a provider switch. Fails loudly once the locked adapter changes.
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const runtime = {}, restoring = new AsyncLocalStorage();
export const sealRuntime = given => { Object.assign(runtime, given); };

// Unsubscribe schedules idle unload in 0.172.0. Wait for the runtime to leave memory before passing config overrides.
async function unloadThread(connection, threadId, deadline) {
  const loaded = async () => (await connection.sendRequest('thread/loaded/list', {})).data.includes(threadId);
  if (!await loaded()) return;
  await connection.sendRequest('thread/unsubscribe', { threadId });
  while (await loaded()) {
    if (Date.now() >= deadline) throw new Error('Codex 线程未能及时卸载，无法刷新 MCP 工具');
    await delay(20);
  }
}

function dynamicRawOutput({ contentItems, success, durationMs }) {
  if (success == null) return undefined;
  return { contentItems, success, durationMs };
}

// A thread that cannot be opened because its MCP services could not be started, or their tools listed, says which services in its data:
// codex-acp reads a message that is JSON as the data of the error it makes of it. The runtime that owns the services
// (isolated-session.mjs) decides, by what it gave up on while the session opened, whether the failure is theirs.
const markedFor = (error, servers) => new Error(JSON.stringify({ message: error.message, _meta: { coda: { mcpUnavailable: { servers } } } }), { cause: error });
// What the app-server answers `thread/start` or `thread/resume` when a required service did not start: `name: error` for each, `; `
// between. The errors are what servers and links said, which may be of that shape too: only the services the call configured are named.
const REQUIRED_FAILED = /Failed to initialize session: required MCP servers failed to initialize: (.*)$/s;
function nativeStartupFailure(error, configured = {}) {
  const failed = REQUIRED_FAILED.exec(error?.message);
  return failed ? markedFor(error, [...failed[1].matchAll(/(?:^|; )([\w-]{1,64}): /g)].map(([, name]) => name)
    .filter(name => Object.hasOwn(configured, name))) : error;
}

// What the patched adapter calls (the import its source is given).
export const codaSealed = {
  get launch() { return runtime.launch; },
  get opensSignedOut() { return runtime.opensSignedOut; },
  connected(connection, child) {
    // The Layer shim supplies fd 4 state over IPC before the outer ACP handshake completes.
    if (runtime.mounted) runtime.started = new Promise(resolve => child.on('message', state => {
      if ('fault' in state || 'hasTokens' in state) Object.assign(runtime.lend, state);
      else {
        runtime.projectEnvironment(state.projectEnvironment);
        resolve();
      }
    }));
    if (runtime.tools) connection.onRequest('item/tool/call', (params, token) => runtime.tools.call(params, token));
    if (runtime.refresh) connection.onRequest('account/chatgptAuthTokens/refresh', params => runtime.refresh(connection, params));
  },
  async request(connection, request) {
    if (request.method === 'initialize') await runtime.started;
    else await runtime.ready?.(connection, request);
    const { method, params } = request;
    if (!runtime.mounted && (method === 'thread/start' || method === 'thread/resume'))
      return { method, params: { ...params, cwd: runtime.workspace, approvalPolicy: 'never', sandbox: 'read-only' } };
    if (method === 'turn/start') {
      await runtime.beforeTurn(connection, params);
      // In Layer, keep the selected approval policy but never start a second OS sandbox.
      if (runtime.mounted) return { method, params: { ...params, sandboxPolicy: { type: 'dangerFullAccess' } } };
      return { method, params: { ...params, approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' } } };
    }
    return request;
  },
  async thread(connection, request) {
    try { return await this.opened(connection, request); }
    // The historical discovery says which service it could not reach; the native one is marked where the app-server answers.
    catch (error) { throw error.unavailable ? markedFor(error, [error.unavailable.server]) : error; }
  },
  async opened(connection, { method, params }) {
    if (runtime.mounted) return connection.sendRequest(method, params);
    const resume = method === 'thread/resume', restored = restoring.getStore() === true;
    const send = params => connection.sendRequest(method, params)
      .catch(error => { throw nativeStartupFailure(error, params.config?.mcp_servers); });
    if (resume && runtime.tools.hasManifest(params.threadId)) return runtime.tools.thread(params, true, send, restored);
    const mcp_servers = await runtime.tools.nativeConfig(restored);
    const configured = { ...params, config: { ...params.config, mcp_servers, thread_unload_delay_secs: 0 } };
    if (!resume || restored) return send(configured);

    // A server at the same address can change its tool list without changing the configuration.
    const deadline = Date.now() + 10_000;
    await unloadThread(connection, params.threadId, deadline);
    for (;;) {
      try { return await send(configured); }
      catch (error) {
        // Codex removes the loaded thread just before it clears the pending-unload marker.
        if (Date.now() >= deadline || error.message !== `thread ${params.threadId} is closing; retry thread/resume after the thread is closed`) throw error;
        await delay(20);
      }
    }
  },
  dynamicRawOutput,
  restoring(work) { return restoring.run(true, work); },
  model(model) {
    if (!runtime.mounted && !runtime.models.has(model)) throw new Error('模型不在锁定的 Codex 模型目录中');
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
  }`, `  const { command, args, cwd, env: sealedEnv, stdio } = codaSealed.launch;
  const codex = spawn(command, args, { cwd, env: sealedEnv, stdio });
  codex.on("error", () => process.exit(1));`],
  ['  connection.listen();\n  codex.on("exit"', '  codaSealed.connected(connection, codex);\n  connection.listen();\n  codex.on("exit"'],
  ['  async sendRequest(request) {', `  async sendRequest(request) {
    request = await codaSealed.request(this.connection, request);
    if (request.method === "thread/start" || request.method === "thread/resume") {
      return codaSealed.thread(this.connection, request);
    }`],
  ['    ...await createExecuteToolCallUpdate(item, item.tool, { arguments: item.arguments }),',
    '    ...await createExecuteToolCallUpdate(item, item.tool, { arguments: item.arguments }, codaSealed.dynamicRawOutput(item)),'],
  [`          name: functionToolName(event.item.tool, event.item.namespace),
          status: event.item.status === "completed" ? "completed" : "failed"
`, `          name: functionToolName(event.item.tool, event.item.namespace),
          status: event.item.status === "completed" ? "completed" : "failed",
          rawOutput: codaSealed.dynamicRawOutput(event.item)
`],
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

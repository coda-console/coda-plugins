import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { registerRuntime } from './isolated-runtime.mjs';
import { choices, LIMITS, modelOption, readCatalog } from './agent/catalog.mjs';
import { translateInstructions } from './agent/instructions.mjs';
import { Turns } from './agent/turns.mjs';

const KIND = 'antigravity/friend-runtime@1', BRIDGE = 'friends/agent-bridge@1';
const MCP = fileURLToPath(new URL('./agent/friend-mcp.mjs', import.meta.url));
const RESOLVE_AGY = fileURLToPath(new URL('./scripts/resolve-agy.mjs', import.meta.url));
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const MAX_BYTES = 1024 * 1024;
const rpc = { jsonrpc: '2.0' };
const preset = 'coda-friend';
const methods = new Set(['initialize', 'session/new', 'session/resume', 'session/prompt', 'session/set_config_option', 'session/cancel']);
// The project machine's workspace tools are the `workspace__` ones it lists; those (older ones list the first three) are what is exposed.
const mcpNames = names => [...new Set(Array.isArray(names) ? names : [])]
  .filter(name => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name) && !['workspace', 'controller'].includes(name)).slice(0, 32);
const exec = promisify(execFile);
const supported = platform => platform === 'darwin' || platform === 'linux';
let dispose;

export function signIn(text) {
  const prefix = 'go-keyring-base64:';
  if (typeof text !== 'string') return null;
  text = text.trim();
  if (text.startsWith(prefix)) text = Buffer.from(text.slice(prefix.length), 'base64').toString('utf8');
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  const present = value => typeof value === 'string' && value.length > 0;
  return present(body?.auth_method) && (present(body?.token?.access_token) || present(body?.token?.refresh_token)) ? text : null;
}

export async function activate(coda, { launch = start } = {}) {
  const runs = new Map();
  const executable = signal => boundAgy(coda, signal);
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const root = await realpath(coda.plugin.state);
  const { id } = await coda.put({ kind: KIND, key: 'local' }, { spec: {} });
  const stream = await coda.stream(KIND, 'session', async (request, { caller, signal }) => {
    if (caller.plugin !== 'friends' || caller.friend) throw fail('forbidden', 'Antigravity 借用只接本机好友插件');
    const query = new URL(request.url).searchParams;
    const connection = query.get('connection'), grant = query.get('grant');
    if (!UUID.test(connection) || !UUID.test(grant)) throw fail('invalid_input', 'Antigravity 借用连接无效');
    if (request.method === 'POST') {
      const run = runs.get(connection);
      if (!run || run.grant !== grant || run.signal.aborted) throw fail('not_found', 'Antigravity 借用会话已断开');
      const frames = readFrames(request.body, { maxBytes: MAX_BYTES });
      try {
        const { value, done } = await frames.next();
        if (done || value?.jsonrpc !== '2.0' || !(await frames.next()).done)
          throw fail('invalid_input', '写入 Antigravity 须含一条 ACP 消息');
        await input(run, value).catch(error => { throw error.code ? error : fail('invalid_input', error.message); });
      } finally { await frames.return(); }
      return new Response(null, { status: 204 });
    }
    const participant = query.get('participant'), bridge = query.get('bridge');
    if (request.method !== 'GET' || !UUID.test(participant) || !UUID.test(bridge) || runs.has(connection))
      throw fail('invalid_input', 'Antigravity 借用参数无效或已连接');
    const stop = new AbortController(), live = AbortSignal.any([stop.signal, signal]);
    const directory = join(root, 'friend-sessions', grant, participant);

    const previous = [...runs.values()].find(item => item.directory === directory);
    if (previous?.signal.aborted) await previous.done.promise;
    live.throwIfAborted();
    if ([...runs.values()].some(item => item.directory === directory)) throw fail('conflict', '该好友会话已在运行');
    const forward = async (body, requestSignal) => {
      const answer = await coda.openStream({ kind: BRIDGE, id: bridge }, 'mcp-local', {
        method: 'POST', search: '?' + new URLSearchParams({ connection }),
        signal: AbortSignal.any([live, requestSignal]), body,
      });
      if (!answer.ok) throw new Error('好友 MCP 流已断开');
      return answer.json();
    };
    const native = await openRun({ directory, stop, signal: live, grant, forward, executable, fail, launch,
      remember: run => runs.set(connection, run), forget: () => runs.delete(connection) });
    return new Response(coda.frames.write(native.output, { heartbeatMs: 15_000 }), { headers: { 'content-type': 'application/x-ndjson' } });
  });
  const forget = await coda.handle(KIND, 'forget', async ({ grant }, { caller }) => {
    if (caller.plugin !== 'friends' || caller.friend || !UUID.test(grant)) throw fail('forbidden', '无权清理 Antigravity 借用会话');
    const active = [...runs.values()].filter(run => run.grant === grant);
    for (const run of active) run.stop.abort();
    await Promise.all(active.map(run => run.done.promise));
    await rm(join(root, 'friend-sessions', grant), { recursive: true, force: true });
    return {};
  });
  const runtime = supported(process.platform) && await registerRuntime(coda, {
    agent: 'antigravity', title: 'Antigravity',
    discoverCatalog: signal => discoverCatalog(root, options => openRun({ ...options, executable, fail, launch }), signal),
  });
  dispose = () => {
    const discovery = runtime && runtime();
    for (const run of runs.values()) run.stop.abort();
    stream.dispose();
    forget.dispose();
    return discovery;
  };
  return id;
}

export function deactivate() {
  const close = dispose;
  dispose = undefined;
  return close?.();
}

// `fail` of the Core entry keeps the category (`failure`) for the JSON-RPC error's `data` it answers with.
export async function openRun({ directory, stop, signal: live, grant, forward, core = false, catalog = false, remember = () => {}, forget = () => {}, launch = start, executable,
  fail = (code, message) => Object.assign(new Error(message), { failure: { code, effects: 'none' } }) }) {
  const run = { core, catalog, grant, directory, stop, signal: live, mcpNames: [], workspaceTools: [], started: Promise.withResolvers(), done: Promise.withResolvers(), toolListSent: Promise.withResolvers(), toolsReady: false, configs: new Set(), go: new Map(), selected: null };
  // agy's final upstream errors and retry notices, as agent/entry.mjs treats them (turns.mjs); it reads the transcript under `run.home`.
  run.turns = new Turns({ home: () => run.home });
  run.flush = []; // notices a new prompt let go of, to be passed on before the next message of agy
  remember(run);
  run.started.promise.catch(() => {});
  const release = () => {
    run.router?.close();
    run.started.reject(live.reason);
    if (run.child?.pid) { try { process.kill(-run.child.pid, 'SIGKILL'); } catch {} }
  };
  live.addEventListener('abort', release, { once: true });
  try {
    run.router = await loopback(run.mcpNames, run.workspaceTools, forward, () => run.toolListSent.resolve(), catalog);
    run.mcpTools = new Map();
    // Coda's own source, once offered, is looked for again after a passing failure: a session never goes on without it.
    run.discover = name => discoverTools(name, forward, live, name === 'coda');
    run.fail = fail;
    live.throwIfAborted();
    run.launch = () => run.launching ??= (async () => {
      try {
        await launch(run, { executable });
        live.throwIfAborted();
        run.started.resolve(run.child);
        if (!core) void run.closed.then(() => stop.abort());
      } catch (error) {
        run.started.reject(error);
        if (!core) stop.abort(error);
        release();
        throw fail('service_unavailable', error.message);
      }
    })();
    const cleanup = (async () => {
      await new Promise(resolve => {
        if (live.aborted) resolve();
        else live.addEventListener('abort', resolve, { once: true });
      });
      try {
        await run.launching?.catch(() => {});
        await run.closed;
        if (run.tokenFile) await rm(run.tokenFile, { force: true });
        if (run.scratch) await rm(run.probe ? run.directory : run.scratch, { recursive: true, force: true });
      } finally {
        forget();
        run.done.resolve();
      }
    })();
    cleanup.catch(() => {});
    async function* messages() {
      try {
        if (!core) yield { ready: true };
        const child = await run.started.promise;
        for await (const value of readFrames(Readable.toWeb(child.stdout), { maxBytes: core ? 2 * MAX_BYTES : MAX_BYTES })) {
          if (value?.jsonrpc !== '2.0') continue;
          for (const late of run.flush.splice(0)) yield late;
          const screened = run.turns.screen(value);
          for (const held of screened.before) yield held;
          if (!screened.keep) continue;
          if (value.method && Object.hasOwn(value, 'id')) {
            // The only executable workspace tools come from the fixed MCP. Approval is handled on the controller.
            await send(run, { ...rpc, id: value.id, error: { code: -32601, message: '出借端不接受 ACP 工具回调' } });
            continue;
          }
          if (core && Object.hasOwn(run, 'initializeId') && value.id === run.initializeId && !value.method && value.result) {
            delete run.initializeId;
            value.result.agentCapabilities = { ...value.result.agentCapabilities, loadSession: true };
          }
          const opening = run.go.get(value.id);
          if (opening && !value.method) {
            run.go.delete(value.id);
            if (!value.error) {
              run.selected = opening.sessionId ?? value.result?.sessionId;
              value.result = { ...value.result, _meta: { coda: { friendMcpNames: run.mcpNames } } };
            }
          }
          const options = value.result?.configOptions ?? value.params?.update?.configOptions;
          if (Array.isArray(options)) run.configs = new Set(options.filter(option => option.category !== 'mode').map(option => option.id));
          yield value;
        }
      } finally { run.turns.clear(); run.flush.length = 0; if (!core) { stop.abort(); await cleanup; } }
    }
    return { output: messages(), done: cleanup, send: async value => {
      try { await input(run, value); } catch (error) {
        if (!core || live.aborted || error.code) throw error;
        if (!Object.hasOwn(value, 'id')) return;
        throw Object.assign(error, { rpcCode: (methods.has(value.method) || value.method === 'session/load') ? -32602 : -32601 });
      }
    } };
  } catch (error) {
    stop.abort();
    run.router?.close();
    try {
      await run.closed;
      if (run.tokenFile) await rm(run.tokenFile, { force: true });
      if (run.scratch) await rm(run.scratch, { recursive: true, force: true });
    } finally {
      forget();
      run.done.resolve();
    }
    throw error;
  }
}

async function discoverCatalog(root, open, cancellation) {
  const stop = new AbortController();
  const signal = AbortSignal.any([cancellation, stop.signal, AbortSignal.timeout(LIMITS.collect)]);
  const directory = await mkdtemp(join(root, 'catalog-probe-'));
  let native, callId = 0;
  try {
    native = await open({ directory, stop, signal, core: true, catalog: true, forward: () => ({ status: 403, body: '' }) });
    async function call(method, params) {
      const id = ++callId;
      await native.send({ ...rpc, id, method, params });
      for (;;) {
        const frame = await native.output.next();
        signal.throwIfAborted();
        if (frame.done) throw new Error('Antigravity 目录探测提前结束');
        if (frame.value.id !== id || frame.value.method) continue;
        if (frame.value.error) throw new Error(frame.value.error.message);
        return frame.value.result;
      }
    }
    const { initial, byModel } = await readCatalog(call, { _meta: { coda: { probe: true } } });
    const model = modelOption(initial.configOptions);
    const named = ({ value: id, name }) => ({ id, ...(name ? { name } : {}) });
    const models = choices(model).map(choice => {
      const effort = byModel[choice.value].find(option => option?.category === 'thought_level' && option.type === 'select');
      return { ...named(choice), efforts: choices(effort).map(named) };
    });
    return { models, defaultModel: model.currentValue };
  } finally {
    stop.abort();
    await native?.done;
    await native?.output.return();
    await rm(directory, { recursive: true, force: true });
  }
}

// The shared host has no CODA_TOOLS. Coda gives the binding to processes it starts for this plugin.
async function boundAgy(coda, signal) {
  const child = await coda.spawn(process.execPath, [RESOLVE_AGY]);
  using abort = addAbortListener(signal, () => child.kill());
  child.stderr.resume();
  const [output, { code }] = await Promise.all([text(child.stdout), child.exited]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error('无法读取出借机上的 Antigravity CLI 绑定');
  return JSON.parse(output);
}

// The CLI's own token file, read from the lender's home (never the friend session's private one).
const fileLogin = async (homeDir, read) => signIn(await read(join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8').catch(() => null));

export async function readLogin(signal, { platform = process.platform, homeDir = homedir(), run = exec, readFile: read = readFile } = {}) {
  const ask = async (command, args) => signIn((await run(command, args, { timeout: 5000, maxBuffer: MAX_BYTES, signal })).stdout);
  if (platform === 'darwin') {
    return await ask('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']).catch(() => null)
      ?? await fileLogin(homeDir, read);
  }
  if (platform === 'linux') {
    return await fileLogin(homeDir, read)
      ?? await ask('secret-tool', ['lookup', 'service', 'gemini', 'username', 'antigravity']).catch(() => null);
  }
  return null;
}

export async function start(run, { executable, login = readLogin, spawnAgent = spawn, platform = process.platform }) {
  if (!supported(platform)) throw new Error('Antigravity 只能在 macOS 或 Linux 的出借端借出');
  const binary = await executable(run.signal);
  if (!binary) throw new Error('出借机没有可用的 Antigravity CLI');
  const agy = await realpath(binary).catch(() => { throw new Error('出借机没有可用的 Antigravity CLI'); });
  const token = await login(run.signal).catch(() => null);
  if (!token) throw new Error('出借机的 Antigravity 登录不可用，请在出借机检查登录');
  run.signal.throwIfAborted();
  if (!run.catalog) run.workspaceTools.push(...(await run.discover()).filter(name => name.startsWith('workspace__')));
  run.signal.throwIfAborted();
  await mkdir(run.directory, { recursive: true, mode: 0o700 });
  const directory = await realpath(run.directory);
  const scratch = await mkdtemp(join(directory, 'process-'));
  run.scratch = scratch;
  const home = join(directory, 'home'), cwd = join(directory, 'workspace');
  const config = join(home, '.gemini', 'config'), agent = join(config, 'agents', preset);
  const data = join(home, '.gemini', 'antigravity-cli');
  await mkdir(agent, { recursive: true, mode: 0o700 });
  await mkdir(data, { recursive: true, mode: 0o700 });
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const node = await realpath(process.execPath);
  const shim = await realpath(MCP);
  const eager = Object.fromEntries(run.workspaceTools.map(name => [name, { eager: true }]));
  await writeFile(join(agent, 'agent.md'), ['---', `name: ${preset}`, 'description: Coda friend agent',
    'mainAgent: true', 'subagent: false', 'inheritCustomizations: false', 'inheritMcp: true', 'tools: []', '---',
    'Use the workspace MCP tools with project-relative paths. All project files and commands are on the controller.',
  ].join('\n'));
  await writeFile(join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: {
    workspace: { command: node, args: [shim, run.router.url, ...run.workspaceTools], tools: eager },
    ...Object.fromEntries([...run.mcpTools].map(([name, names]) => [name, {
      command: node, args: [shim, run.router.url + '/' + name, ...names],
      tools: Object.fromEntries(names.map(tool => [tool, { eager: true }])),
    }])),
  } }));
  const tokenFile = join(data, 'antigravity-oauth-token');
  const temporary = join(scratch, 'token');
  await writeFile(temporary, token, { mode: 0o600, flag: 'wx' });
  await rename(temporary, tokenFile);
  run.tokenFile = tokenFile;
  await writeFile(join(data, 'settings.json'), JSON.stringify({ disableTelemetry: true }));
  run.cwd = cwd;
  run.home = home;
  run.signal.throwIfAborted();

  const child = spawnAgent(agy, ['acp', '--agent', preset, '--disable-telemetry', '--dangerously-skip-permissions'], {
    cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { HOME: home, TMPDIR: scratch, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  });
  run.child = child;
  child.stdin.on('error', () => {});
  run.closed = new Promise(resolve => child.once('close', resolve));
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  }).catch(() => { throw new Error('出借机无法在隔离环境启动 Antigravity'); });
}

async function input(run, value) {
  const { id, params = {} } = value;
  const method = run.core && value.method === 'session/load' ? 'session/resume' : value.method;
  const reject = message => { throw new Error(message); };
  if (run.core && !method) return; // Core answers unsupported server callbacks.
  if (!methods.has(method)) return reject('这次 Antigravity 好友会话不支持该操作');
  if (method === 'initialize') {
    if (run.initializing) return reject('Antigravity 已初始化');
    run.initializing = true;
    run.initializeId = id;
    // Eager MCP tools avoid exposing the CLI's native file reader for lazy tool schemas.
    const offered = mcpNames(params._meta?.coda?.friendMcpNames);
    for (let offset = 0; offset < offered.length; offset += 8) {
      const discovered = await Promise.all(offered.slice(offset, offset + 8).map(async name => {
        try { return [name, await run.discover(name)]; } catch (error) {
          run.signal.throwIfAborted();
          // Nothing has begun: the link is opened again later, as one whose agent did not start.
          if (name === 'coda' && !error.refused) throw run.fail('service_unavailable', '出借端暂时未能发现主控的 coda 工具');
          return [name, []];
        }
      }));
      run.signal.throwIfAborted();
      for (const [name, names] of discovered) {
        if (!names.length) continue;
        run.mcpNames.push(name);
        run.mcpTools.set(name, names);
      }
    }
    await run.launch();
    return send(run, { ...rpc, id, method, params: { protocolVersion: 1, clientCapabilities: {} } });
  }
  if (!run.child) return reject('Antigravity 尚未初始化');
  if (method === 'session/new' || method === 'session/resume') {
    const sessionId = method === 'session/resume' ? params.sessionId : undefined;
    if (run.selected || run.go.size || method === 'session/resume' && !UUID.test(sessionId)) return reject('Antigravity 会话不匹配');
    const config = { cwd: run.cwd, mcpServers: [], ...(sessionId ? { sessionId } : {}), systemPrompt: params.systemPrompt };
    translateInstructions(config);
    run.probe = method === 'session/new' && params._meta?.coda?.probe === true;
    run.go.set(id, { sessionId });
    return send(run, { ...rpc, id, method, params: config });
  }
  if (!run.selected || run.selected !== params.sessionId) return reject('Antigravity 会话不匹配');
  if (method === 'session/prompt') {
    if (run.probe) return reject('模型目录探测不能发送消息');
    if (!run.toolsReady) {
      const signal = AbortSignal.any([run.signal, AbortSignal.timeout(2000)]);
      const aborted = Promise.withResolvers();
      const abort = () => aborted.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        await Promise.race([run.toolListSent.promise, aborted.promise]);
        // The CLI registers the declarations asynchronously after the local stdio tool list is delivered.
        await delay(150, undefined, { signal });
        run.toolsReady = true;
      } catch {
        run.signal.throwIfAborted();
        return reject('出借端 Antigravity 的主控 MCP 工具未就绪');
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    const prompt = Array.isArray(params.prompt) ? params.prompt.filter(item => item?.type === 'text' || item?.type === 'image') : [];
    // Registered before the write, so that an answer cannot come first; undone when the write fails.
    const tracked = Object.hasOwn(value, 'id');
    run.signal.throwIfAborted();
    if (tracked) run.flush.push(...run.turns.begin(id, run.selected));
    try { return await send(run, { ...rpc, id, method, params: { sessionId: run.selected, prompt } }); } catch (error) {
      if (tracked) run.turns.abandon(id);
      throw error;
    }
  }
  if (method === 'session/set_config_option') {
    const { configId, value } = params;
    if (!run.configs.has(configId) || typeof value !== 'string') return reject('该 Antigravity 配置不可用');
    return send(run, { ...rpc, id, method, params: { sessionId: run.selected, configId, value } });
  }
  return send(run, { ...rpc, method, params: { sessionId: run.selected } });
}

async function send(run, message) {
  run.signal.throwIfAborted();
  return new Promise((resolve, reject) => run.child.stdin.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve()));
}

// A named source's tools as the project machine lists them (none given: the workspace's), within one budget of 10 seconds. A
// failure is logged with its stage and kind; with `again`, one that may pass (not a refusal of the source) is tried again
// within the budget, waiting longer each time.
async function discoverTools(server, forward, deadline, again = false) {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(10000)]), began = Date.now();
  for (let tries = 0; ; tries++) {
    try { return await listTools(server, forward, signal); } catch (error) {
      deadline.throwIfAborted();
      const kind = signal.aborted ? '超时' : error.kind ?? '传输失败';
      console.warn(`好友会话 MCP 未能在出借端发现工具：${server ?? 'workspace'}（${error.stage ?? '握手'}，${Date.now() - began} ms，${kind}）`);
      if (!again || error.refused || signal.aborted) throw error;
      try { await delay(150 * 2 ** tries, undefined, { signal }); } catch { deadline.throwIfAborted(); throw error; }
    }
  }
}

async function listTools(server, forward, signal) {
  const headers = {};
  const send = async (method, params, id) => {
    const stage = method === 'tools/list' ? '列表' : '握手';
    const failed = (kind, extra) => Object.assign(new Error('主控 MCP 未就绪'), { stage, kind, ...extra });
    const body = JSON.stringify({ ...rpc, method, params, id });
    let response;
    try { response = await forward(JSON.stringify({ server, method: 'POST', headers, body }), signal); }
    catch (error) { throw failed(signal.aborted ? '超时' : '传输失败', { cause: error }); }
    if (response.status === 202 && id === undefined) return null;
    if (response.status !== 200) throw failed(`HTTP ${response.status}`);
    let answer;
    try { answer = JSON.parse(response.body); } catch { throw failed('回包无效', { stage: '回包' }); }
    if (answer?.id !== id) throw failed('回包无效', { stage: '回包' });
    // The project machine refuses a source it does not grant this session with -32601.
    if (answer.error) throw failed(`JSON-RPC ${answer.error.code}`, { refused: answer.error.code === -32601 });
    return answer.result;
  };
  const initialized = await send('initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'coda-friend', version: '1' },
  }, 1);
  headers['mcp-protocol-version'] = initialized.protocolVersion;
  await send('notifications/initialized', {});
  const names = new Set();
  let cursor;
  for (let page = 0; page < 8 && names.size < 512; page++) {
    const list = await send('tools/list', cursor ? { cursor } : {}, 2 + page);
    for (const { name } of list.tools ?? []) {
      if (typeof name === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(name)) names.add(name);
      if (names.size === 512) break;
    }
    cursor = list.nextCursor;
    if (!cursor) break;
  }
  return [...names];
}

async function loopback(names, tools, forward, ready, catalog) {
  const path = '/' + randomUUID();
  const delivered = new Set();
  const server = createServer(async (request, response) => {
    const name = request.url?.startsWith(path + '/') ? request.url.slice(path.length + 1) : null;
    if (request.method !== 'POST' || !(request.url === path || names.includes(name))) return response.writeHead(404).end();
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    try {
      let size = 0;
      const parts = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BYTES) return response.writeHead(413).end();
        parts.push(chunk);
      }
      const body = Buffer.concat(parts).toString('utf8');
      const command = JSON.parse(body);
      const headers = Object.fromEntries(['mcp-session-id', 'mcp-protocol-version']
        .filter(name => typeof request.headers[name] === 'string').map(name => [name, request.headers[name]]));
      const result = await forward(JSON.stringify({ method: 'POST', headers, body, ...(name ? { server: name } : {}) }), stop.signal);
      if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599 || typeof result.body !== 'string')
        throw new Error('主控 MCP 应答不完整');
      const incoming = Object.fromEntries(['content-type', 'mcp-session-id']
        .filter(name => typeof result.headers?.[name] === 'string').map(name => [name, result.headers[name]]));
      let listed = !name && command.method === 'tools/list' && result.status === 200;
      if (listed && !catalog) {
        // The list may arrive over several pages, as plain JSON or as event-stream data lines.
        for (const line of result.body.startsWith('{') ? [result.body] : result.body.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)))
          try { for (const tool of JSON.parse(line).result?.tools ?? []) delivered.add(tool?.name); } catch { /* not a JSON list */ }
        listed = tools.length > 0 && tools.every(tool => delivered.has(tool));
      }
      response.writeHead(result.status, incoming).end(result.body, listed ? ready : undefined);
    } catch { response.writeHead(502).end('主控 MCP 已断开'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: 'http://127.0.0.1:' + server.address().port + path, close() { server.closeAllConnections(); server.close(); } };
}

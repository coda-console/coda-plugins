// 仅在独立子进程运行固定版本。上游代码不随 npm 包分发。
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { compileFunction } from 'node:vm';
import { createRequire } from 'node:module';
import { loadSource, revision } from './source.mjs';
import { installation, poll } from './connection.mjs';
import * as session from './session.mjs';
import { toolContract } from './tools.mjs';
import { runTurn, Turns, uploadMark } from './turn.mjs';

const source = session.adapt(await loadSource(process.env.CODA_PLUGIN_STATE));
const port = 3182;
const host = '127.0.0.1';
const prefix = '/' + randomUUID();
const site = await installation(process.env.CODA_PLUGIN_STATE);
const epoch = site && randomUUID();
const noop = () => {};
// 保留上游 Express 路由，替换其通配 CORS 与对外监听。禁止计数 API、远程附件和正文日志。
const start = source.indexOf('// CORS support');
const end = source.indexOf('app.post("/bridge/message"');
const listen = source.lastIndexOf('app.listen(');
const usage = source.indexOf('const textFilesTokens = files', end);
const open = source.indexOf('if (!isEphemeral && shouldOpenGhostChat) {', usage);
const turn = source.indexOf('let finalRawResponse = "";', end);
const finish = source.indexOf('const hasToolCalls = toolCalls.length', turn);
if (start < 0 || end <= start || usage <= end || open <= usage || turn <= open || finish <= turn || listen <= finish)
  throw new Error('网页桥版本不匹配');
// 单轮替换上游的多轮思考、宽松标记解析和自动追问，保留原有会话和 OpenAI 输出。
// 跳过上游对合成附件的计数，按实际发往网页的消息计数。
const managed = (source.slice(end, usage) + source.slice(open, turn))
  // 脚本已从网页恢复代码围栏，保留参数或正文里的字面量「···」。
  .replaceAll('createDotFenceTransformer()', '({ push: text => text, flush: () => "" })')
  // 模型和强度只随当前请求交给网页，不拼入正文，也不启用上游的多次生成。
  .replace('const abortState = { aborted: false };', `
    const webTarget = model === "gemini-web" ? undefined : { model, effort: reasoning_effort };
    const abortState = { aborted: false, webTarget, toolContinuation: false };
  `)
  .replace('if (!isEphemeral && shouldOpenGhostChat) {', `
    const previous = isContinuation ? ghostSession.previous : null;
    abortState.returningTools = session.isToolReturn(messages);
    const input = session.turnInput(req.body, previous);
    abortState.previousId = previous?.id;
    // 直连也可能回传已核对的工具结果，但不因此取得机主选档权限。
    abortState.toolContinuation = Boolean(req.body.codaOwner && abortState.returningTools);
    if (!isEphemeral && shouldOpenGhostChat) {
  `)
  .replaceAll('performAction("new_chat")', 'performAction("new_chat", { webTarget: abortState.webTarget })')
  .replace('await performAction("prompt",', 'if (abortState.aborted) throw Error("Cancelled"); await performAction("prompt",')
  // 只采用上游的会话判定。忽略其改写的 prompt 和合成附件，续轮按已核对的前缀截取原消息。
  .replace('performAction("start_completion", {},',
    'if (abortState.aborted) return onTurnError(); performAction("start_completion", { webTarget: abortState.webTarget, previousId: abortState.previousId, toolContinuation: abortState.toolContinuation, returningTools: abortState.returningTools, plan: abortState.plan },') + `
    const fullReasoningAccumulated = "";
    const { toolCalls, cleanText } = await runTurn(input => {
      inputTokens = turns.prepare(input, tab(), estimateTokens);
      return runSingleGeminiTurn(input);
    }, { ...input, abortState, emitContent, fromNetwork: () => turns.fromNetwork, checkTools: toolContract(req.body).mismatch });
    if (abortState.aborted) return;
    if (ghostSession) {
      ghostSession.previous = session.previousTurn(req.body, toolCalls, cleanText, turns.completedId);
    }
  ` + source.slice(finish, listen)
  .replaceAll('error: { message: err.message, type: "bridge_error" }', 'error: turns.errorFrame(err, abortState.returningTools)')
  .replace('releaseBridgeLock();', `
    outbox = outbox.filter(action => action.command === "stop_response");
    turns.release();
    if (abortState.aborted) ghostSession = null;
    releaseBridgeLock();`)
  .replace('console.error("[CHAT] Execution error:", err.message);', 'ghostSession = null;');
const factory = compileFunction(source.slice(0, start).replace('let nextActionId = 1;', 'let nextActionId = Date.now();')
  .replace('outbox.push({ behaviour:', 'turns.command(command, id, tab()); outbox.push({ behaviour:') +
  `
  app.use("/bridge/message", (req, res, next) => turns.accept(req, res, () => {
    if (req.body.behaviour === "disconnect") {
      for (const action of pendingActions.values()) action.reject(Error("网页连接已断开"));
      pendingActions.clear();
      outbox = [];
    }
    next();
  }, tab(), pendingActions));
  // 读取请求体期间标签可能已离开。不能把上一页的请求交给新接入的页或排队。
  app.use("/v1/chat/completions", (req, res, next) => {
    if (!req.codaRegistration || req.codaRegistration !== tab()?.registration) {
      if (session.isToolReturn(req.body.messages))
        return res.status(502).json({ error: session.toolRejection });
      return res.sendStatus(503);
    }
    if (isBusy) return res.sendStatus(409);
    turns.begin(req.headers['x-coda-turn'], res);
    next();
  });
  ` +
  managed +
  `
  let generation = 0;
  return { app, tab, busy: () => isBusy, take: () => turns.take(outbox.splice(0)),
    touch(page, claim) {
      if (page !== activeTab) {
        activeTab = page;
        ghostSession = null;
      }
      // 重登前已开始读取的请求和未领取的命令不能跨登记送达。
      if (claim) {
        page.registration = {};
        page.generation = ++generation;
        outbox = [];
      }
      page.lastPoll = Date.now();
    }
  };`,
  ['require', 'process', 'console', 'fetch', 'turns', 'runTurn', 'session', 'toolContract']);
const bridge = factory(createRequire(import.meta.url),
  { env: {}, hrtime: process.hrtime, stdout: { write: noop } },
  { log: noop, warn: noop, error: noop },
  async () => { throw new Error('网页桥仅支持文本'); },
  // 黑匣子事件经进程管道交给插件模块写盘。
  new Turns(event => process.stdout.write(JSON.stringify(event) + '\n')), runTurn, session, toolContract);

// 只允许上游用户脚本的两个入口和本机状态。模型入口的随机前缀只通过进程管道交给插件。
const server = createServer((req, res) => {
  const reject = () => res.writeHead(404).end();
  if (req.headers.host !== host + ':' + port) return reject();
  const url = req.url;
  const origin = req.headers.origin;
  if (origin && origin !== 'https://gemini.google.com' && !/^(chrome|moz)-extension:\/\//.test(origin)) return reject();
  if (req.method === 'GET' && url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    const auto = epoch && req.headers['x-coda-bridge'] === '2' ? { site, epoch } : undefined;
    return res.end(JSON.stringify({ codaManaged: true, connected: Boolean(bridge.tab()), busy: bridge.busy(), auto }));
  }
  if (url === prefix + '/v1/models' && req.method === 'GET' ||
      url === prefix + '/v1/chat/completions' && req.method === 'POST') {
    if (req.headers.origin) return reject();
    res.setHeader(uploadMark, '0');
    req.codaRegistration = bridge.tab()?.registration;
    if (req.method === 'POST' && bridge.busy()) return res.writeHead(409).end();
    req.url = url.slice(prefix.length);
  } else {
    if (req.method === 'GET' && url.startsWith('/bridge/poll?')) {
      const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
      const batch = poll(bridge, params, site, epoch);
      if (!batch) return reject();
      res.setHeader('cache-control', 'no-store');
      if (!Object.keys(batch).length) return res.writeHead(204).end();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(batch));
    } else if (req.method !== 'POST' || url !== '/bridge/message' ||
        !req.headers['content-type']?.startsWith('application/json')) return reject();
  }
  bridge.app(req, res);
});
// 就绪行带上本进程实际加载的上游版本，由插件记进运行记录。
server.listen(port, host, () => process.stdout.write(prefix + ' ' + revision + '\n'));

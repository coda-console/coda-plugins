// 仅在独立子进程运行固定版本。上游代码不随 npm 包分发。
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { compileFunction } from 'node:vm';
import { createRequire } from 'node:module';
import { loadSource } from './source.mjs';
import * as session from './session.mjs';
import { runTurn, Turns } from './turn.mjs';

const source = session.adapt(await loadSource(process.env.CODA_PLUGIN_STATE));
const port = 3182;
const host = '127.0.0.1';
const prefix = '/' + randomUUID();
const noop = () => {};
// 保留上游 Express 路由，替换其通配 CORS 与对外监听。禁止计数 API、远程附件和正文日志。
const start = source.indexOf('// CORS support');
const end = source.indexOf('app.get("/bridge/poll"');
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
    const returningTools = previous?.ids.length > 0;
    if (returningTools &&
        (ghostSession.webTarget?.model !== webTarget?.model || ghostSession.webTarget?.effort !== webTarget?.effort))
      throw Error("网页工具续轮档位不匹配");
    abortState.toolContinuation = Boolean(req.body.codaOwner && returningTools);
    if (!isEphemeral && shouldOpenGhostChat) {
  `)
  .replaceAll('performAction("new_chat")', 'performAction("new_chat", { webTarget: abortState.webTarget })')
  .replace('await performAction("prompt",', 'if (abortState.aborted) throw Error("Cancelled"); await performAction("prompt",')
  // 只采用上游的会话判定。忽略其改写的 prompt 和合成附件，续轮按已核对的前缀截取原消息。
  .replace('performAction("start_completion", {},',
    'if (abortState.aborted) return onTurnError(); performAction("start_completion", { webTarget: abortState.webTarget, toolContinuation: abortState.toolContinuation },') + `
    const fullReasoningAccumulated = "";
    const { toolCalls, cleanText } = await runTurn(input => {
      inputTokens = estimateTokens(input.promptText);
      return runSingleGeminiTurn(input);
    }, {
      messages: previous ? req.body.messages.slice(previous.length) : req.body.messages,
      schema: formatToolsSchema(req.body.tools), abortState, emitContent
    });
    if (abortState.aborted) return;
    if (ghostSession) {
      ghostSession.previous = session.previousTurn(req.body.messages, toolCalls, cleanText);
      ghostSession.webTarget = webTarget;
      ghostSession.codaOwner = req.body.codaOwner === true;
    }
  ` + source.slice(finish, listen)
  .replace('releaseBridgeLock();', `
    outbox = outbox.filter(action => action.command === "stop_response");
    turns.release();
    if (abortState.aborted) ghostSession = null;
    releaseBridgeLock();`)
  .replace('console.error("[CHAT] Execution error:", err.message);', 'ghostSession = null;');
const factory = compileFunction(source.slice(0, start).replace('let nextActionId = 1;', 'let nextActionId = Date.now();')
  .replace('outbox.push({ behaviour:', 'turns.command(command, id); outbox.push({ behaviour:') +
  '\napp.use("/bridge/message", (req, res, next) => turns.accept(req, res, next, tab()));\n' +
  managed +
  '\nreturn {app, connected: () => Boolean(tab()), busy: () => isBusy};',
  ['require', 'process', 'console', 'fetch', 'turns', 'runTurn', 'session']);
const bridge = factory(createRequire(import.meta.url),
  { env: {}, hrtime: process.hrtime, stdout: { write: noop } },
  { log: noop, warn: noop, error: noop },
  async () => { throw new Error('网页桥仅支持文本'); }, new Turns(), runTurn, session);

// 只允许上游用户脚本的两个入口和本机状态。模型入口的随机前缀只通过进程管道交给插件。
const server = createServer((req, res) => {
  const reject = () => res.writeHead(404).end();
  if (req.headers.host !== host + ':' + port) return reject();
  const url = req.url;
  if (req.method === 'GET' && url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ codaManaged: true, connected: bridge.connected(), busy: bridge.busy() }));
  }
  if (url === prefix + '/v1/models' && req.method === 'GET' ||
      url === prefix + '/v1/chat/completions' && req.method === 'POST') {
    if (req.headers.origin) return reject();
    if (req.method === 'POST' && !bridge.connected()) return res.writeHead(503).end();
    if (req.method === 'POST' && bridge.busy()) return res.writeHead(409).end();
    req.url = url.slice(prefix.length);
  } else {
    const origin = req.headers.origin;
    if (origin && origin !== 'https://gemini.google.com' && !/^(chrome|moz)-extension:\/\//.test(origin)) return reject();
    if (req.method === 'GET' && url.startsWith('/bridge/poll?')) {
      const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
      // 旧脚本可能忽略档位或折叠工具参数中的空格，不能让它领取任务。
      if (params.get('coda') !== '1' || params.get('models') !== '1' || params.get('reply') !== '1' ||
          !params.get('tab') || params.get('top') !== '1' ||
          !params.get('href')?.startsWith('https://gemini.google.com/')) return reject();
      if (bridge.busy()) params.delete('claim');
      req.url = '/bridge/poll?' + params;
    } else if (req.method !== 'POST' || url !== '/bridge/message' ||
        !req.headers['content-type']?.startsWith('application/json')) return reject();
  }
  bridge.app(req, res);
});
server.listen(port, host, () => process.stdout.write(prefix + '\n'));

// 仅在独立子进程运行固定版本。上游代码和浏览器脚本不随 npm 包分发。
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { compileFunction } from 'node:vm';
import { createRequire } from 'node:module';
import { loadSource } from './source.mjs';

const source = await loadSource(process.env.CODA_PLUGIN_STATE);
const port = 3182;
const host = '127.0.0.1';
const prefix = '/' + randomUUID();
const noop = () => {};
// 保留上游 Express 路由，替换其通配 CORS 与对外监听。禁止计数 API、远程附件和正文日志。
const start = source.indexOf('// CORS support');
const end = source.indexOf('app.get("/bridge/poll"');
const listen = source.lastIndexOf('app.listen(');
if (start < 0 || end <= start || listen <= end) throw new Error('网页桥版本不匹配');
const factory = compileFunction(source.slice(0, start) +
  '\napp.use("/bridge/message", (req, res, next) => checkMessage(req, res, next, tab()));\n' +
  source.slice(end, listen) +
  '\nreturn {app, connected: () => Boolean(tab()), busy: () => isBusy};',
  ['require', 'process', 'console', 'fetch', 'checkMessage']);
function checkMessage(req, res, next, tab) {
  if (!tab || req.body?.tabId !== tab.id || typeof req.body.href !== 'string' ||
      !req.body.href.startsWith('https://gemini.google.com/')) return res.sendStatus(403);
  next();
}
const bridge = factory(createRequire(import.meta.url),
  { env: {}, hrtime: process.hrtime, stdout: { write: noop } },
  { log: noop, warn: noop, error: noop },
  async () => { throw new Error('网页桥仅支持文本'); }, checkMessage);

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
    req.url = url.slice(prefix.length);
  } else {
    const origin = req.headers.origin;
    if (origin && origin !== 'https://gemini.google.com' && !/^(chrome|moz)-extension:\/\//.test(origin)) return reject();
    if (req.method === 'GET' && url.startsWith('/bridge/poll?')) {
      const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
      if (!params.get('tab') || params.get('top') !== '1' ||
          !params.get('href')?.startsWith('https://gemini.google.com/')) return reject();
    } else if (req.method !== 'POST' || url !== '/bridge/message' ||
        !req.headers['content-type']?.startsWith('application/json')) return reject();
  }
  bridge.app(req, res);
});
server.listen(port, host, () => process.stdout.write(prefix + '\n'));

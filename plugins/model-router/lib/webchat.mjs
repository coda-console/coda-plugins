// 独立的机主服务。没有策略、叶子或备用地址，不能经来源管理或空间直连转发。
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const BRIDGE = 'models/l-gemini-bridge-openai-b2a96cc89c';
export const OWNER_BRIDGE = 'models/l-gemini-bridge-webchat-08b892335d';
const MODEL = 'gemini-web';
const namedModels = new Map(['Hydrogen', 'Neon', 'Carbon'].map(name => [MODEL + '-' + name.toLowerCase(), name]));
const reconnect = '请在本机打开空白 Gemini 临时对话，点击「连接 Coda」并保持页面打开。';

// 共享模块没有会话环境。每个请求由宿主给新进程注入当下的服务，只取指定入口，绝不传回整个环境。
if (import.meta.main) {
  const services = JSON.parse(process.env.CODA_MODEL_PROVIDERS || '{}');
  const owner = Object.hasOwn(services, OWNER_BRIDGE);
  const service = services[owner ? OWNER_BRIDGE : BRIDGE];
  if (service?.api === 'openai-completions' && typeof service.url === 'string' &&
      service.url.includes('/webchat/') === owner) process.stdout.write(service.url);
}

async function resolveBridge(coda, signal, selection) {
  signal.throwIfAborted();
  const child = await coda.spawn(process.execPath, [fileURLToPath(import.meta.url)], {});
  child.stdin.end();
  child.stderr.resume();
  const kill = () => child.kill();
  signal.addEventListener('abort', kill, { once: true });
  try {
    if (signal.aborted) kill();
    const [address, { code }] = await Promise.all([text(child.stdout), child.exited]);
    signal.throwIfAborted();
    if (code !== 0 || !/^http:\/\/127\.0\.0\.1:\d+\/resources\/openai-completions\/[a-f0-9-]{36}\/(?:webchat\/)?[a-f0-9-]{36}\/v1$/.test(address)) return null;
    if (selection === OWNER_BRIDGE && !address.includes('/webchat/')) return null;
    return address;
  } finally { signal.removeEventListener('abort', kill); }
}

// 直接用回环 HTTP，不跟随重定向、不沿用客户端凭据、Cookie 或代理，也不复用失效连接。
function send(url, signal, body, session) {
  return new Promise((resolve, reject) => {
    const headers = body ? { 'content-type': 'application/json', 'content-length': body.length } : {};
    if (session) headers['x-session-id'] = session;
    const req = request(url, { agent: false, method: body ? 'POST' : 'GET', headers, signal }, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

async function read(url, signal) {
  const reply = await send(url, signal);
  if (reply.statusCode !== 200) { reply.destroy(); throw new Error(); }
  const chunks = [];
  let size = 0;
  for await (const chunk of reply) {
    if ((size += chunk.length) > 256 * 1024) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function modelAt(address, signal) {
  const list = await read(address + '/models', signal);
  return list?.data?.find(m => m?.id === MODEL && m.owned_by === 'google-web-bridge');
}

// Pi 1.5 在 SDK 之外还会重试 5xx/429。网页请求可能已送达，按不可重试的请求失败返回。
function answer(res, status, value) {
  if (res.req.method === 'POST' && (status >= 500 || [408, 409, 429].includes(status))) status = 422;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-should-retry': 'false' });
  res.end(JSON.stringify(typeof value === 'string' ? { error: { message: value, type: 'webchat_error' } } : value));
}

export class WebChat {
  constructor(coda, port) {
    this.coda = coda;
    this.port = port;
    this.state = 'off';
  }

  async start() {
    let changed = false;
    this.listener = this.coda.settings.onChange(settings => { changed = true; this.configure(settings); });
    const settings = await this.coda.settings.get();
    if (!changed) this.configure(settings);
  }

  configure(settings) {
    const selection = settings['model-router.webChat'];
    if (this.binding && this.binding.selection === selection) return;
    this.binding?.stop.abort();
    this.binding?.handle.dispose();
    this.binding = null;
    this.state = selection ? 'invalid' : 'off';
    if (selection !== BRIDGE && selection !== OWNER_BRIDGE) return;
    const base = '/webchat/' + randomUUID() + '/v1';
    const handle = this.coda.modelServices.registerLocal('webchat', { url: 'http://127.0.0.1:' + this.port + base });
    this.binding = { selection, base, handle, stop: new AbortController() };
    this.state = 'bound';
  }

  dispose() {
    this.listener?.dispose();
    this.configure({});
  }

  async status() {
    const binding = this.binding;
    if (!binding) return this.state;
    const signal = AbortSignal.any([binding.stop.signal, AbortSignal.timeout(5000)]);
    try {
      const address = await resolveBridge(this.coda, signal, binding.selection);
      if (!address || !await modelAt(address, signal)) return 'unavailable';
    } catch { return 'unavailable'; }
    // 3182 只用于读取托管网关的公开健康摘要。外置模式不能由模型列表推断网页已连接。
    try {
      const value = await read('http://127.0.0.1:3182/health', signal);
      if (value?.codaManaged === true && typeof value.connected === 'boolean' && typeof value.busy === 'boolean') {
        return !value.connected ? 'disconnected' : value.busy ? 'busy' : 'ready';
      }
    } catch {}
    return 'unknown';
  }

  async serve(req, res, readBody, limit) {
    const binding = this.binding;
    const list = req.method === 'GET' && req.url === binding?.base + '/models';
    const chat = req.method === 'POST' && req.url === binding?.base + '/chat/completions';
    if (!binding || (!list && !chat)) return answer(res, 404, '没有这个本机入口');
    const stop = new AbortController();
    res.once('close', () => stop.abort());
    const signal = AbortSignal.any([binding.stop.signal, stop.signal, AbortSignal.timeout(list ? 7000 : 900000)]);
    try {
      let body, named = false;
      if (chat) {
        try {
          body = await readBody(req, limit);
          const { model, reasoning_effort } = JSON.parse(body.toString());
          if (model !== MODEL && !namedModels.has(model)) return answer(res, 400, '本机网页入口只支持 gemini-web 系列');
          named = namedModels.has(model);
          if (named && !['low', 'medium', 'high'].includes(reasoning_effort))
            return answer(res, 400, '请为 Gemini 网页模型选择低、中或高推理强度');
        } catch (e) { return answer(res, e.tooLarge ? 413 : 400, '请检查 Chat 请求格式或大小'); }
      }
      const address = await resolveBridge(this.coda, AbortSignal.any([signal, AbortSignal.timeout(4000)]), binding.selection);
      if (!address) return answer(res, 503, '本机 Gemini Bridge 未就绪，请检查插件和来源设置');
      // 旧版或外置 Bridge 只接受原入口。具名请求绝不交给直连。
      const owner = address.includes('/webchat/');
      if (named && !owner) return answer(res, 400, '机主网页选档不可用，请检查托管 Gemini Bridge');
      if (list) {
        const source = await modelAt(address, signal);
        if (!source) return answer(res, 503, '本机缺少 gemini-web');
        const ids = [MODEL, ...Array.from(namedModels.keys()).filter(id =>
          owner && Array.isArray(source.web_models) && source.web_models.includes(id))];
        return answer(res, 200, { object: 'list', data: ids.map(id => ({
          id, object: 'model', display_name: id === MODEL ? '模型路由 · gemini-web' : '模型路由 · Gemini 4 ' + namedModels.get(id),
          input_modalities: ['text'], owned_by: 'model-router',
        })) });
      }
      const reply = await send(address + '/chat/completions', signal, body, req.headers['x-session-id']);
      if (reply.statusCode !== 200) {
        reply.destroy();
        const code = reply.statusCode >= 400 ? reply.statusCode : 502;
        return answer(res, code, code === 503 ? reconnect : code === 409 ? '网页桥正在处理上一个请求' : '本机 Gemini Bridge 未能完成请求，请检查网页桥状态');
      }
      const type = reply.headers['content-type'] ?? '';
      if (!/^(text\/event-stream|application\/json)(;|$)/i.test(type)) { reply.destroy(); return answer(res, 502, '网页桥响应格式不符'); }
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      await pipeline(reply, res, { signal });
    } catch {
      if (!res.destroyed && !res.headersSent) answer(res, 503, reconnect);
      else res.destroy();
    } finally { stop.abort(); }
  }
}

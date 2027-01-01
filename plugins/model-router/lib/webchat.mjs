// 独立的机主服务。没有策略、叶子或备用地址，不能经来源管理或空间直连转发。
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const BRIDGE = 'models/l-gemini-bridge-openai-b2a96cc89c';
export const OWNER_BRIDGE = 'models/l-gemini-bridge-webchat-08b892335d';
const MODEL = 'gemini-web';
const namedModels = new Map(['Hydrogen', 'Neon', 'Carbon'].map(name => [MODEL + '-' + name.toLowerCase(), name]));
const reconnect = '自动重连只恢复连接，结果不明时请勿重发消息或工具调用。请在本机打开空白 Gemini 临时对话，点击「连接 Coda」并保持页面打开。';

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
  constructor(coda, port, machine) {
    this.file = coda.plugin?.state && join(coda.plugin.state, 'webchat-binding');
    this.machine = machine;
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

  updateMachine(machine) {
    if (this.machine?.id === machine?.id && this.machine?.owner === machine?.owner) return;
    this.machine = machine;
    if (this.binding) this.configure({ 'model-router.webChat': this.binding.selection });
  }

  // 只有同一机主、同一来源的完整记录能恢复随机路径。端口和 Bridge 地址不落盘。
  saved(file = this.file) {
    try { return readFileSync(file, 'utf8'); } catch { return null; }
  }

  // 先删后写：写不进去时盘上也不留旧值。
  store(record, epoch) {
    const epochFile = this.file + '-epoch';
    for (const file of [epochFile, this.file]) {
      try { rmSync(file, { force: true }); }
      catch (error) { if (error.code !== 'ENOTDIR') throw error; }
    }
    if (!record) return;
    mkdirSync(this.coda.plugin.state, { recursive: true });
    for (const [file, value] of [[epochFile, epoch], [this.file, record]]) {
      const tmp = this.file + '.' + randomUUID();
      writeFileSync(tmp, value, { mode: 0o600 });
      renameSync(tmp, file);
    }
  }

  configure(settings) {
    if (this.disposed) return;
    const selection = settings['model-router.webChat'];
    const { id, owner } = this.machine ?? {};
    const valid = selection === BRIDGE || selection === OWNER_BRIDGE;
    // 绑定没变就以内存为准；只有本进程第一次配置才认盘上的记录。
    const target = createHash('sha256').update(JSON.stringify([id, owner, selection])).digest('hex');
    if (target === this.target) return;
    const first = this.target === undefined;
    this.target = target;
    let token = randomUUID(), record, identity, epoch, restored = false;
    if (this.file && valid && id && owner) {
      const encode = value => value + ':' + createHash('sha256').update(JSON.stringify([id, owner, selection, value])).digest('hex');
      const saved = first ? this.saved() : null;
      const previous = saved?.slice(0, 36);
      if (/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(previous) &&
          saved === encode(previous)) token = previous;
      record = encode(token);
      // 绑定纪元是每次绑定变化都换的随机值。盘上读不出完整的、记着当前绑定的值，也当作变了。
      const [, kept, keptTarget] = (first && /^([a-f0-9-]{36}) ([a-f0-9]{64})$/.exec(this.saved(this.file + '-epoch'))) || [];
      epoch = keptTarget === target ? kept : randomUUID();
      restored = record === saved && epoch === kept;
      // 本次绑定的标识，只换随机路径时不变。Pi 据此核对换过的入口和已保存的选档。
      identity = createHash('sha256').update(JSON.stringify([id, owner, selection, epoch])).digest('hex');
    }
    this.release();
    this.state = selection ? 'invalid' : 'off';
    if (valid) {
      const base = '/webchat/' + token + '/v1';
      const handle = this.coda.modelServices.registerLocal('webchat', { url: 'http://127.0.0.1:' + this.port + base });
      this.binding = { selection, base, handle, record, identity, stop: new AbortController() };
      this.state = 'bound';
    }
    // 写盘放最后：失败时旧入口已撤掉、新值已在内存里，错误照常抛出。
    if (this.file && !restored) this.store(record, epoch + ' ' + target);
  }

  release() {
    const binding = this.binding;
    this.binding = null;
    binding?.stop.abort();
    binding?.handle.dispose();
  }

  dispose() {
    this.disposed = true;
    this.listener?.dispose();
    this.release();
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
      signal.throwIfAborted();
      if (binding.record && this.saved() !== binding.record) return answer(res, 404, '本机入口已失效');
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
          input_modalities: ['text'], owned_by: 'model-router', webchat_binding: binding.identity,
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
      // 网页回复的用量是估算的：Coda 的模型服务入口见到这个头就不记。
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-coda-usage': 'estimated' });
      await pipeline(reply, res, { signal });
    } catch {
      if (!res.destroyed && !res.headersSent) answer(res, 503, reconnect);
      else res.destroy();
    } finally { stop.abort(); }
  }
}

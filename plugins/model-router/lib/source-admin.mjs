// 流式服务 `source-admin`：管理页原地增删改本机 Sources 的 HTTP 入口。只给本机与已配对的客户端（管理页）调用，别的后端与插件一律 403；响应一律 JSON、no-store，绝不回显 API Key。
//   GET  /sources          → { sources: [...] }
//   POST /sources          → 新建或更新（body 是 Source 配置，加 apiKeyAction: keep|set|clear 与 set 时的 apiKey；createOnly: true 时 id 已有就回 400，不覆盖；expectedRevision 给了就要求现存条目的 configRevision 与之相等，否则 409），回完整条目
//   POST /sources/delete   → { target: { id, expectedRevision } }：条件删除，持有机上这条的 configRevision 与之相等才删，否则 409、什么也没动；
//                            只带 target、不带顶层 id（旧版持有机只认顶层 id，收到它会回 404 而不会无条件删）。旧客户端的 { id } 照旧无条件删除。
//   POST /sources/models   → { id }（已保存的）或 { source, apiKey? }（临时配置，Key 不落盘），回 { ids }
//   POST /sources/test     → { id }（已保存的）或 { source, apiKey? }（临时配置，Key 不落盘），回 { ok, status, models?, latencyMs, error? }
export const MAX_BODY = 256 * 1024;

const respond = (status, value, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});
const fail = (status, text, headers) => respond(status, { error: { message: text } }, headers);

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request.body ?? []) {
    length += chunk.length;
    if (length > MAX_BODY) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('请求体不是合法的 JSON'), { status: 400 }); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('请求体须为 JSON 对象'), { status: 400 });
  return value;
}

const message = error => String(error?.message ?? error).slice(0, 200);
const ROUTES = { '/sources': ['GET', 'POST'], '/sources/delete': ['POST'], '/sources/models': ['POST'], '/sources/test': ['POST'] };

export function sourceAdmin(service, log = () => {}, webStatus) {
  // 上游没回答或回答不合规是 502；配置不合规则（TypeError）照旧是 400。
  const upstream = work => work.catch(error => { throw error instanceof TypeError ? error : Object.assign(new Error(`拉不到型号列表：${message(error)}`), { status: 502 }); });
  const missing = id => fail(404, `没有这个 Source：${id}`);
  const post = {
    async '/sources'(body) {
      const { apiKeyAction, apiKey, createOnly, expectedRevision, ...config } = body;
      return respond(200, await service.save(config, { apiKeyAction, apiKey, createOnly, expectedRevision }));
    },
    async '/sources/delete'({ target, ...rest }) {
      if (target === undefined) {
        const gone = typeof rest.id === 'string' ? await service.remove(rest.id) : null;
        return gone ? respond(200, { ...gone, deleted: true }) : missing(rest.id);
      }
      if (Object.keys(rest).length) throw new TypeError('条件删除只收 target，不能再带顶层 id 等字段');
      if (target === null || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).some(key => key !== 'id' && key !== 'expectedRevision')) throw new TypeError('target 须为只含 id 与 expectedRevision 的对象');
      if (typeof target.id !== 'string') throw new TypeError('target.id 须为字符串');
      if (!Number.isSafeInteger(target.expectedRevision) || target.expectedRevision < 1) throw new TypeError('target.expectedRevision 须为正整数');
      const gone = await service.remove(target.id, { expectedRevision: target.expectedRevision });
      return gone ? respond(200, { ...gone, deleted: true }) : missing(target.id);
    },
    async '/sources/models'({ id, source, apiKey }) {
      if (source !== undefined) return respond(200, { ids: await upstream(service.trial(source, apiKey)) });
      const ids = typeof id === 'string' ? await upstream(service.probe(id)) : null;
      return ids ? respond(200, { ids }) : missing(id);
    },
    async '/sources/test'({ id, source, apiKey }) {
      if (source !== undefined) return respond(200, await service.testTrial(source, apiKey));
      const result = typeof id === 'string' ? await service.testSaved(id) : null;
      return result ? respond(200, result) : missing(id);
    },
  };
  return async (request, { caller }) => {
    const client = typeof caller?.device === 'string' && caller.device.length > 0 && caller.role === 'client';
    if (caller?.local !== true && !client) return fail(403, '管理入口仅供本机与已配对的客户端调用');
    const path = new URL(request.url).pathname, methods = ROUTES[path];
    if (path === '/webchat' && webStatus && request.method === 'GET') {
      if (caller.local !== true || caller.plugin || caller.friend) return fail(403, '仅本机可查看');
      return respond(200, { state: await webStatus() });
    }
    if (!methods) return fail(404, '未知管理路径');
    if (!methods.includes(request.method)) return fail(405, `需要 ${methods.join(' 或 ')}`, { allow: methods.join(', ') });
    try {
      if (request.method === 'GET') return respond(200, { sources: service.list() });
      return await post[path](await readJson(request));
    } catch (error) {
      if (error instanceof TypeError) return fail(400, error.message);
      if (error.status) return fail(error.status, error.message);
      log(`source-admin ${request.method} ${path} 失败：${message(error)}`);
      return fail(500, message(error));
    }
  };
}

// Agent 预填来源确认单（save-source）与来源查询（list-sources）的底层能力：
//   · 持有机解析：本机与空间里装了 model-router 的各台机器（取各机 key 为 node 的策略记录），按名称或机器 ID 指定；
//   · coda.self 的 source-list、source-get、source-save：本机直接用 SourceService，别的机器经 model-router/policy@1 的 source-ops 流；
//   · API Key 只能经 `save-source-*/apiKey` 临时文件传入：读完（成败都）立刻销毁，不进命令行、日志、返回体与错误文本；
//   · serveSourceOps：持有机侧的 source-ops 流，只收 model-router 插件自己的后端节点，响应 no-store、绝不回显 Key。
import { closeSync, constants, fstatSync, openSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { POLICY } from './policy.mjs';
import { authOf, normalizeApiKey, normalizeSource } from './protocols.mjs';
import { MAX_BODY } from './source-admin.mjs';

const PLUGIN = 'model-router';
const KEY_ACTIONS = ['keep', 'set', 'clear'];
const KEY_FILE_BYTES = 8192;
export const CHECK = '请用 source-get 或持有机的管理页核对实际配置（list-sources 只看已发布的记录摘要），不要盲目重试';
const UPGRADE = '目标机的 model-router 版本尚未支持远程配置来源，请先升级该机插件，或在该机的管理页直接操作';
const message = error => String(error?.message ?? error).slice(0, 200);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 读出并立刻销毁密文临时文件：O_NONBLOCK 让没有写端的 FIFO 不会卡住 open；路径、符号链接、文件类型、大小与权限全部通过才算合法的临时文件（读完成败都删，连同空的上级目录）；没通过的一概不动。抛 TypeError，消息里没有 Key。
function takeApiKey(file) {
  if (typeof file !== 'string' || !isAbsolute(file) || basename(file) !== 'apiKey' || !basename(dirname(file)).startsWith('save-source-'))
    throw new TypeError('apiKeyFile 须为 save-source-*/apiKey 形式的绝对路径');
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { throw new TypeError('apiKeyFile 打不开（不存在、是符号链接或无权读取）'); }
  let owned = false;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > KEY_FILE_BYTES || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
      throw new TypeError(`apiKeyFile 须为不超过 ${KEY_FILE_BYTES} 字节、仅属主可读写的常规文件`);
    owned = true;
    return normalizeApiKey(readFileSync(fd, 'utf8').replace(/\r?\n$/, ''));
  } finally {
    closeSync(fd);
    if (owned) {
      rmSync(file, { force: true });
      try { rmdirSync(dirname(file)); } catch {}
    }
  }
}

// 工作流脚本的兜底：没走到 source-save 时销毁合法的密文临时文件（规则同 takeApiKey，不合法的路径一概不动，已不存在也无妨）。
export function discardApiKeyFile(file) {
  try { takeApiKey(file); } catch {}
}

// 精确命中返回配置；只差大小写的返回 clashId；都没有两者皆空。
function lookup(sources, id) {
  const entries = sources.list(), exact = entries.find(source => source.id === id);
  if (exact) return { source: exact, clashId: null };
  return { source: null, clashId: entries.find(source => source.id.toLowerCase() === id.toLowerCase())?.id ?? null };
}

// 保存后的非密摘要（holder 有就带上持有机）。
function summaryOf(saved, holder) {
  const open = authOf(saved).kind === 'none';
  return {
    recordId: saved.recordId, id: saved.id, ...(holder ? { holder: holder.machine, holderName: holder.name } : {}), name: saved.name, protocol: saved.protocol,
    baseUrlHost: new URL(saved.baseUrl).host, authMode: open ? 'none' : 'configured', models: saved.models, capabilities: saved.capabilities,
    enabled: saved.enabled, keySet: saved.keySet, ready: saved.enabled && (open || saved.keySet), configRevision: saved.configRevision,
  };
}

const isStrings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const isRevision = value => Number.isSafeInteger(value) && value >= 1;
const CONFIG_FIELDS = ['id', 'name', 'protocol', 'baseUrl', 'authMode', 'authHeader', 'models', 'headers', 'extraBody', 'capabilities', 'enabled'];
// 远端回的完整非密配置：id 与请求的一致、持久化配置的必填字段齐全且类型对、配置合规、有 keySet 与 configRevision；按白名单重新投影（与本机的条目同形），不合规是 null。
function fullEntry(value, id) {
  if (!isObject(value) || value.id !== id || typeof value.keySet !== 'boolean' || !isRevision(value.configRevision) || !(value.recordId === null || typeof value.recordId === 'string')) return null;
  if (['name', 'protocol', 'baseUrl', 'authMode'].some(key => typeof value[key] !== 'string') || !isStrings(value.models) || !isStrings(value.capabilities)
    || !isObject(value.headers) || !isObject(value.extraBody) || typeof value.enabled !== 'boolean' || (value.authMode === 'header' && typeof value.authHeader !== 'string')) return null;   // 缺的字段不让 normalizeSource 补默认值
  const { source, problem } = normalizeSource(Object.fromEntries(CONFIG_FIELDS.filter(key => value[key] !== undefined).map(key => [key, value[key]])));
  if (problem) return null;
  return { recordId: value.recordId, ...source, keySet: value.keySet, configRevision: value.configRevision, ...(Number.isSafeInteger(value.updatedAt) ? { updatedAt: value.updatedAt } : {}) };
}
// 远端回的保存摘要：必填字段齐全且 id 与请求的一致，按白名单投影；不合规是 null。
function summaryEntry(value, id) {
  if (!isObject(value) || value.id !== id || !(value.recordId === null || typeof value.recordId === 'string') || typeof value.name !== 'string' || typeof value.protocol !== 'string'
    || typeof value.baseUrlHost !== 'string' || !['none', 'configured'].includes(value.authMode) || !isStrings(value.models) || !isStrings(value.capabilities)
    || ['enabled', 'keySet', 'ready'].some(key => typeof value[key] !== 'boolean') || !isRevision(value.configRevision)) return null;
  const { recordId, name, protocol, baseUrlHost, authMode, models, capabilities, enabled, keySet, ready, configRevision } = value;
  return { recordId, id, name, protocol, baseUrlHost, authMode, models, capabilities, enabled, keySet, ready, configRevision };
}
const CLIENT_CODES = { 400: 'invalid_input', 403: 'forbidden', 404: 'unsupported', 409: 'conflict', 413: 'invalid_input' };

export class SourceOps {
  // `router`：ModelRouter；`timeouts`：远端请求的时限（毫秒）。
  constructor(router, { get = 15_000, save = 20_000 } = {}) {
    Object.assign(this, { router, timeouts: { get, save } });
  }

  fail(code, text) { return this.router.coda.error(code, text, { effects: 'none' }); }

  // 候选持有机：空间里每台装了本插件的机器一项（同机多条记录取本机的或 key 为 node 的），本机在前，其余按名称、ID 排序。
  async holders() {
    const { coda, sync } = this.router;
    await sync.writing;
    const owners = new Map();
    for (const record of await coda.list(POLICY)) {
      const kept = owners.get(record.owner);
      if (!kept || (record.local && !kept.local) || (!kept.local && record.key === 'node' && kept.key !== 'node')) owners.set(record.owner, record);
    }
    return [...owners.values()].map(record => ({
      machine: record.owner, name: (record.local ? sync.machineName : null) ?? record.status?.machine ?? record.location ?? record.owner, local: Boolean(record.local),
      offline: this.router.sourceOffline({ local: Boolean(record.local), offline: record.offline, owner: record.owner }), recordId: record.id,
    })).sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name) || a.machine.localeCompare(b.machine));
  }

  // 省略或空字符串是本机；否则先按机器 ID，再按名称（忽略大小写）精确匹配。
  // exact：只按机器 ID 精确匹配（不许省略，也不回落到名称），确认单写回时锁定用户看到的那台机器。
  async resolveHolder(input, { requireOnline = true, exact = false } = {}) {
    const holders = await this.holders();
    if (exact && (typeof input !== 'string' || !input)) throw this.fail('invalid_input', 'exactHolder 要求 holder 是持有机的机器 ID');
    if (input === undefined || input === '') {
      const local = holders.find(holder => holder.local);
      if (!local) throw this.fail('unavailable', '本机的持有机记录还没有就绪，请稍后再试');
      return local;
    }
    if (typeof input !== 'string') throw this.fail('invalid_input', 'holder 须为字符串（持有机的名称或机器 ID）');
    const listed = holders.map(holder => `${holder.name}（${holder.machine}）`).join('、');
    let found = holders.filter(holder => holder.machine === input);
    if (!found.length && !exact) found = holders.filter(holder => holder.name.toLowerCase() === input.toLowerCase());
    if (!found.length) throw this.fail('not_found', `没有这台持有机：${input}；当前可用：${listed || '无'}`);
    if (found.length > 1) throw this.fail('invalid_input', `有多台持有机叫 ${input}：${found.map(holder => `${holder.name}（${holder.machine}）`).join('、')}；请改用机器 ID 指定`);
    if (requireOnline && found[0].offline) throw this.fail('unavailable', `持有机 ${found[0].name}（${found[0].machine}）当前离线，稍后再试`);
    return found[0];
  }

  async list({ holder } = {}) {
    const holders = await this.holders(), all = holder === undefined || holder === '';
    const chosen = all ? holders : [await this.resolveHolder(holder, { requireOnline: false })];
    const names = new Map(holders.map(one => [one.machine, one.name]));
    const sources = this.router.status().sources
      .filter(source => all || source.owner === chosen[0].machine)
      .map(({ owner, location, ...rest }) => ({ holder: owner, holderName: names.get(owner) ?? location, ...rest }));
    return { holders: chosen, sources };
  }

  async get({ holder, id } = {}) {
    if (typeof id !== 'string' || !id) throw this.fail('invalid_input', 'id 须为非空字符串');
    const target = await this.resolveHolder(holder);
    if (target.local) return { holder: target, ...lookup(this.router.sources, id) };
    const { status, value, reason, legacy } = await this.remote(target, { action: 'get', id }, this.timeouts.get);
    if (legacy) throw this.fail('unavailable', UPGRADE);
    if (status === 0) throw this.fail('unavailable', `持有机 ${target.name} 暂时连不上（${reason}）`);
    if (status === 200) {
      const source = isObject(value) && value.source !== null ? fullEntry(value.source, id) : null;
      if (isObject(value) && (value.clashId === null || typeof value.clashId === 'string') && (value.source === null || source)) return { holder: target, source: value.source === null ? null : source, clashId: value.clashId };
      throw this.fail('upstream_failed', `持有机 ${target.name} 的回包不合规`);
    }
    throw this.fail(status === 403 ? 'unavailable' : 'upstream_failed', String(value?.error?.message ?? `持有机 ${target.name} 拒绝了请求（HTTP ${status}）`).slice(0, 200));
  }

  // 保存一条来源。Key 只认 apiKeyFile；回 { ok, effects, code, message } 而不抛：effects 为 none 表示什么也没改，unknown 表示可能已改（先 list-sources 核对，别盲目重试）。
  async save(input = {}) {
    const refuse = (code, text) => ({ ok: false, effects: 'none', code, message: text });
    try {
      const { holder, source, apiKeyAction = 'keep', apiKeyFile = '', createOnly = false, exactHolder = false, expectedRevision } = input;
      if (Object.hasOwn(input, 'apiKey')) return refuse('invalid_input', '不接受 apiKey：API Key 只能经 apiKeyFile 传入');
      if (!KEY_ACTIONS.includes(apiKeyAction)) return refuse('invalid_input', `apiKeyAction 须为 ${KEY_ACTIONS.join('、')} 之一`);
      if (apiKeyAction !== 'set' && apiKeyFile) return refuse('invalid_input', 'apiKeyFile 只能与 apiKeyAction 为 set 同用');
      const apiKey = apiKeyAction === 'set' ? takeApiKey(apiKeyFile) : null;   // 先读先销毁：之后不论成败，磁盘上都没有密文临时文件
      if (typeof createOnly !== 'boolean') return refuse('invalid_input', 'createOnly 须为布尔');
      if (typeof exactHolder !== 'boolean') return refuse('invalid_input', 'exactHolder 须为布尔');
      if (expectedRevision !== undefined && !isRevision(expectedRevision)) return refuse('invalid_input', 'expectedRevision 须为正整数');
      const { source: normalized, problem } = normalizeSource(source);
      if (problem) return refuse('invalid_input', problem);
      const target = await this.resolveHolder(holder, { exact: exactHolder });
      const request = { source: normalized, apiKeyAction, ...(apiKey !== null ? { apiKey } : {}), createOnly, ...(expectedRevision !== undefined ? { expectedRevision } : {}) };
      return target.local ? await this.saveLocal(target, request) : await this.saveRemote(target, request);
    } catch (error) {
      return refuse(error instanceof TypeError ? 'invalid_input' : error?.code ?? 'invalid_input', message(error));
    }
  }

  async saveLocal(holder, { source, ...options }) {
    try {
      const { created, entry } = await this.router.sources.saveDetail(source, options);
      return { ok: true, created, holder, source: summaryOf(entry, holder) };
    } catch (error) {
      if (error instanceof TypeError || error.status === 409) return { ok: false, effects: 'none', code: error.status === 409 ? 'conflict' : 'invalid_input', message: message(error) };
      return {
        ok: false, effects: 'unknown', code: error.persisted ? 'publish_failed' : 'write_failed',
        message: `${error.persisted ? '配置已写入持有机，但没能发布记录' : '写入持有机时出错'}（${message(error)}）；${CHECK}`,
      };
    }
  }

  async saveRemote(holder, { source, ...options }) {
    const { status, value, reason, legacy } = await this.remote(holder, { action: 'save', source, ...options }, this.timeouts.save);
    const summary = status === 200 && isObject(value) && typeof value.created === 'boolean' ? summaryEntry(value.source, source.id) : null;
    if (summary) return { ok: true, created: value.created, holder, source: { ...summary, holder: holder.machine, holderName: holder.name } };
    if (legacy) return { ok: false, effects: 'none', code: 'unsupported', message: UPGRADE };
    if (Object.hasOwn(CLIENT_CODES, status)) return { ok: false, effects: 'none', code: CLIENT_CODES[status], message: String(value?.error?.message ?? `持有机拒绝了请求（HTTP ${status}）`).slice(0, 200) };
    return { ok: false, effects: 'unknown', code: 'unknown', message: `持有机 ${holder.name} 没有给出确定的结果（${reason ?? `HTTP ${status}`}），配置可能已写入；${CHECK}` };
  }

  // 向持有机的 source-ops 流发一次请求：回 { status, value }（value 是解析出的 JSON，没有就是 undefined）；连不上、超时、中断是 status 0 加 reason；旧版持有机（没有这个流：404，或没有新版的结构化 403）带 legacy。
  async remote(holder, payload, ms) {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), ms);
    try {
      const response = await this.router.coda.openStream({ kind: POLICY, id: holder.recordId }, 'source-ops',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: stop.signal });
      const text = await response.text();
      let value;
      try { value = JSON.parse(text); } catch {}
      return { status: response.status, value, legacy: response.status === 404 || (response.status === 403 && value?.error?.code !== 'forbidden') };
    } catch (error) {
      if (!stop.signal.aborted && (error?.code === 'not_found' || error?.code === 'forbidden' || error?.status === 404)) return { status: 404, legacy: true };
      return { status: 0, reason: stop.signal.aborted ? '超时' : error?.code ?? '连接中断' };
    } finally { clearTimeout(timer); }
  }
}

const reply = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const refuse = (status, code, text) => reply(status, { error: { code, message: text } });
const FIELDS = { get: ['action', 'id'], save: ['action', 'source', 'apiKeyAction', 'apiKey', 'createOnly', 'expectedRevision'] };

// 请求体至多 MAX_BODY 字节：超了立即放下读取，返回 null。
async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// 流 `source-ops` 的服务端：只收 model-router 插件自己的后端节点（有机器名、非好友、非客户端），且只开在 key 为 node 的策略记录上。
export function serveSourceOps(sources, log = () => {}) {
  return async (request, ctx) => {
    const caller = ctx?.caller;
    if (!(caller?.plugin === PLUGIN && typeof caller.machine === 'string' && caller.machine && !caller.friend && caller.role !== 'client') || ctx?.record?.key !== 'node')
      return refuse(403, 'forbidden', 'source-ops 只收 model-router 插件自己的后端节点对节点策略记录的请求');
    const text = await readBody(request);
    if (text === null) return refuse(413, 'too_large', `请求体超过 ${MAX_BODY} 字节`);
    let body;
    try { body = JSON.parse(text); } catch { return refuse(400, 'invalid_input', '请求体不是合法的 JSON'); }
    if (!isObject(body) || typeof body.action !== 'string' || !Object.hasOwn(FIELDS, body.action)) return refuse(400, 'invalid_input', '请求体须为 JSON 对象，action 为 get 或 save');
    const stray = Object.keys(body).find(key => !FIELDS[body.action].includes(key));
    if (stray) return refuse(400, 'invalid_input', `不认识 ${stray}`);
    if (body.action === 'get') return typeof body.id === 'string' && body.id ? reply(200, lookup(sources, body.id)) : refuse(400, 'invalid_input', 'id 须为非空字符串');
    const { source, apiKeyAction, apiKey, createOnly, expectedRevision } = body;
    if (!isObject(source)) return refuse(400, 'invalid_input', 'source 须为对象');
    try {
      const { created, entry } = await sources.saveDetail(source, { apiKeyAction, apiKey, createOnly, expectedRevision });
      return reply(200, { created, source: summaryOf(entry) });
    } catch (error) {
      if (error instanceof TypeError) return refuse(400, 'invalid_input', message(error));
      if (error.status === 409) return refuse(409, 'conflict', message(error));
      log(`source-ops 保存失败：${message(error)}`);
      return refuse(500, 'internal', `保存失败：${message(error)}`);
    }
  };
}

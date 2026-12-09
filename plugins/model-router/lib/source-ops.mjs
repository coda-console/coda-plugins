// Agent 预填来源确认单（save-source）与来源查询（list-sources）的底层能力：
//   · 持有机解析：本机与空间里装了 model-router 的各台机器（取各机 key 为 node 的策略记录），按名称或机器 ID 指定；
//   · coda.self 的 source-list、source-get、source-save：本机直接用 SourceService，别的机器经 model-router/policy@1 的 source-ops 流；
//   · API Key 只能经 `save-source-*/apiKey` 临时文件传入：读完（成败都）立刻销毁，不进命令行、日志、返回体与错误文本；
//   · serveSourceOps：持有机侧的 source-ops 流，只收 model-router 插件自己的后端节点，响应 no-store、绝不回显 Key。
import { closeSync, constants, fstatSync, openSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { POLICY } from './policy.mjs';
import { normalizeApiKey, normalizeSource } from './protocols.mjs';
import { MAX_BODY } from './source-admin.mjs';
import { projectSourceSummary } from './source-service.mjs';

const PLUGIN = 'model-router';
const KEY_ACTIONS = ['keep', 'set', 'clear'];
const KEY_FILE_BYTES = 8192;
const PAGE_BYTES = 512 * 1024;   // source-list 一页的 JSON 字节预算：远低于 coda.self 回包的 1 MiB 上限
export const CHECK = '请用 source-get 或持有机的管理页核对实际配置（list-sources 只看已发布的记录摘要），不要盲目重试';
const UPGRADE = '目标机的 model-router 版本尚未支持远程配置来源，请先升级该机插件，或在该机的管理页直接操作';
const message = error => String(error?.message ?? error).slice(0, 200);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const isKeyPath = file => typeof file === 'string' && isAbsolute(file) && basename(file) === 'apiKey' && basename(dirname(file)).startsWith('save-source-');
const isKeyFile = stat => stat.isFile() && stat.size <= KEY_FILE_BYTES && (process.platform === 'win32' || (stat.mode & 0o777) === 0o600);
const openKeyFile = file => openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
// 删掉合法的密文临时文件，再尽力删空的上级目录；密文删不掉就抛（系统错误带路径，只留错误码）。
function removeKeyFile(file) {
  try { rmSync(file, { force: true }); } catch (error) { throw new Error(`清理临时 API Key 文件失败（${error.code ?? 'IO_ERROR'}）`); }
  try { rmdirSync(dirname(file)); } catch {}
}

// 读出并立刻销毁密文临时文件：O_NONBLOCK 让没有写端的 FIFO 不会卡住 open；路径、符号链接、文件类型、大小与权限全部通过才算合法的临时文件（读完成败都删，连同空的上级目录；密文文件删不掉则中止保存）；没通过的一概不动。抛错的消息里没有 Key 与路径。
function takeApiKey(file) {
  if (!isKeyPath(file)) throw new TypeError('apiKeyFile 须为 save-source-*/apiKey 形式的绝对路径');
  let fd;
  try { fd = openKeyFile(file); } catch { throw new TypeError('apiKeyFile 打不开（不存在、是符号链接或无权读取）'); }
  let owned = false;
  try {
    if (!isKeyFile(fstatSync(fd)))
      throw new TypeError(`apiKeyFile 须为不超过 ${KEY_FILE_BYTES} 字节、仅属主可读写的常规文件`);
    owned = true;
    return normalizeApiKey(readFileSync(fd, 'utf8').replace(/\r?\n$/, ''));
  } finally {
    closeSync(fd);
    if (owned) removeKeyFile(file);   // 密文删不掉就中止保存
  }
}

// 工作流脚本的兜底：没走到 source-save 时销毁合法的密文临时文件（规则同 takeApiKey）。
// 回 { removed: true }（没有文件或已删掉）、{ removed: false, skipped: true }（不是合法的临时文件，不动）或 { removed: false, error }（合法但删不掉；error 不含路径）。
export function discardApiKeyFile(file) {
  if (file === '') return { removed: true };
  if (!isKeyPath(file)) return { removed: false, skipped: true };
  let fd, legit;
  try { fd = openKeyFile(file); } catch (error) { return error.code === 'ENOENT' ? { removed: true } : { removed: false, skipped: true }; }
  try { legit = isKeyFile(fstatSync(fd)); } finally { closeSync(fd); }
  if (!legit) return { removed: false, skipped: true };
  try { removeKeyFile(file); } catch (error) { return { removed: false, error: error.message }; }
  return { removed: true };
}

// 旧版持有机发布的 lastError 可能带密文路径：路径段换成「…」。
// 先按 Node 文件系统错误的路径字段（`, open '…`）整行脱敏（路径被截断在 source-secrets 之前、或含另一种引号也不漏）；再兜底：引号包裹的（目录名可含空格与另一类引号，缺闭合引号的也算）和无引号的路径。
const FS_PATH = /(,\s*(?:open|read|stat|lstat|scandir|unlink|rename|mkdir|chmod|access)\s+)(['"])[^\r\n]*/gi;
const PATH = /'[^'\r\n]*(?:source-secrets|\.key)[^'\r\n]*'?|"[^"\r\n]*(?:source-secrets|\.key)[^"\r\n]*"?|(?:[A-Za-z]:)?[\\/][^\s'"]*(?:source-secrets|\.key)[^\s'"]*/g;
const scrub = text => typeof text === 'string' ? text.replace(FS_PATH, '$1$2…$2').replace(PATH, found => /['"]/.test(found[0]) ? `${found[0]}…${found[0]}` : '…') : text;

// 精确命中返回配置；只差大小写的返回 clashId；都没有两者皆空。
function lookup(sources, id) {
  const entries = sources.list(), exact = entries.find(source => source.id === id);
  if (exact) return { source: exact, clashId: null };
  return { source: null, clashId: entries.find(source => source.id.toLowerCase() === id.toLowerCase())?.id ?? null };
}

// 保存后的非密摘要（holder 有就带上持有机）。
function summaryOf(saved, holder) {
  return { recordId: saved.recordId, ...(holder ? { holder: holder.machine, holderName: holder.name } : {}), ...projectSourceSummary(saved) };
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
  // `pageBytes`：source-list 一页的字节预算。
  constructor(router, { get = 15_000, save = 20_000, pageBytes = PAGE_BYTES } = {}) {
    Object.assign(this, { router, timeouts: { get, save }, pageBytes });
  }

  fail(code, text) { return this.router.coda.error(code, text, { effects: 'none' }); }

  // 候选持有机：空间里每台装了本插件的机器一项（同机多条记录取本机的或 key 为 node 的），本机在前，其余按名称、ID 排序。
  async holders() {
    const { coda, sync } = this.router;
    await sync.writing;
    const owners = new Map();
    for (const record of await coda.list(POLICY)) {
      if (record.plugin !== PLUGIN || (record.local && record.key !== 'node')) continue;   // 别的插件发布的同名协议记录不是持有机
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

  // 按字节预算分页：来源按 (holder, id, recordId) 稳定排序，取排序键严格大于 cursor 的装满一页（至少一条），后面还有就给 nextCursor（本页末项的排序键 JSON）；只有首页（cursor 省略或空）带 holders。
  // 键集游标不记服务端状态：翻页期间删记录不会漏项。
  async list({ holder, cursor = '', maxBytes = this.pageBytes } = {}) {
    let after = null;
    if (typeof cursor !== 'string') throw this.fail('invalid_input', 'cursor 须为字符串');
    if (cursor) {
      try { after = JSON.parse(cursor); } catch {}
      if (!Array.isArray(after) || after.length !== 3 || after.some(part => typeof part !== 'string')) throw this.fail('invalid_input', 'cursor 不合规，须为上一页给出的 nextCursor');
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw this.fail('invalid_input', 'maxBytes 须为正整数');
    const holders = await this.holders(), all = holder === undefined || holder === '';
    const chosen = all ? holders : [await this.resolveHolder(holder, { requireOnline: false })];
    const names = new Map(holders.map(one => [one.machine, one.name]));
    const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0), keyOf = source => [source.holder, source.id, source.recordId ?? ''];
    const compare = (x, y) => order(x[0], y[0]) || order(x[1], y[1]) || order(x[2], y[2]);
    const sources = this.router.status().sources
      .filter(source => all || source.owner === chosen[0].machine)
      .map(({ owner, location, lastError, ...rest }) => ({ holder: owner, holderName: names.get(owner) ?? location, ...rest, ...(lastError === undefined ? {} : { lastError: scrub(lastError) }) }))
      .sort((a, b) => compare(keyOf(a), keyOf(b)))
      .filter(source => !after || compare(keyOf(source), after) > 0);
    const page = [], first = !cursor;
    let bytes = first ? Buffer.byteLength(JSON.stringify(chosen)) : 0;
    for (const source of sources) {
      const size = Buffer.byteLength(JSON.stringify(source)) + 1;
      if (page.length && bytes + size > maxBytes) break;
      page.push(source);
      bytes += size;
    }
    return { holders: first ? chosen : [], sources: page, ...(page.length < sources.length ? { nextCursor: JSON.stringify(keyOf(page.at(-1))) } : {}) };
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
      if (error.effects === 'none') return { ok: false, effects: 'none', code: 'write_failed', message: message(error) };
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
    if (status >= 500 && value?.error?.effects === 'none') return { ok: false, effects: 'none', code: typeof value.error.code === 'string' ? value.error.code : 'write_failed', message: message(value.error.message ?? `持有机拒绝了请求（HTTP ${status}）`) };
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
      return reply(500, { error: { code: 'internal', effects: error.effects === 'none' ? 'none' : 'unknown', message: `保存失败：${message(error)}` } });
    }
  };
}

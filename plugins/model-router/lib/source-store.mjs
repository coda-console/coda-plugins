// Sources 的本机存储：非密配置在 sources.json（临时文件 + rename 原子写回），API Key 单独在 source-secrets/<id>.key（目录 0700、文件 0600）。
// 密文不进 sources.json、记录、日志与错误文本；对外只有 `keySet`，原 Key 只能经 readSecret 给持有机发上游请求用。方法都是同步的，一次一件。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ID, normalizeApiKey, normalizeSource } from './protocols.mjs';

const message = error => String(error?.message ?? error).slice(0, 200);
const KEY_ACTIONS = ['keep', 'set', 'clear'];

export class SourceStore {
  constructor(dir, { now = Date.now, log = () => {} } = {}) {
    Object.assign(this, { now, log });
    this.file = join(dir, 'sources.json');
    this.secrets = join(dir, 'source-secrets');
    this.sources = new Map();   // id → { ...规整后的配置, configRevision, updatedAt }
  }

  load() {
    let text;
    try { text = readFileSync(this.file, 'utf8'); } catch (error) {
      // 首次启动：空库（状态目录的路径上有文件，ENOTDIR，同样不可能有旧配置）。别的读不了的情况不能当空库，否则会撤下已有记录、覆写旧文件
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
      throw error;
    }
    for (const [id, one] of Object.entries(JSON.parse(text).sources)) {
      const { configRevision, updatedAt, ...config } = one, { source, problem } = normalizeSource(config);
      if (problem || source.id !== id || this.clash(id) || !Number.isSafeInteger(configRevision) || configRevision < 1 || !Number.isSafeInteger(updatedAt)) {
        this.log(`sources.json 里的 ${id} 不合规则，忽略：${problem ?? '版本、时间或 id 不合规'}`);
        continue;
      }
      this.sources.set(id, { ...source, configRevision, updatedAt });
    }
  }

  persist(next) {
    mkdirSync(join(this.file, '..'), { recursive: true });
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ version: 1, sources: Object.fromEntries(next) })}\n`, { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  keyFile(id) {
    if (!ID.test(id)) throw new TypeError('id 不合规则');
    return join(this.secrets, `${id.toLowerCase()}.key`);   // id 大小写不敏感唯一，大小写不同的写法不会各占一个文件系统名
  }

  // 已有的、与 id 只差大小写的另一个 id。
  clash(id) { return [...this.sources.keys()].find(other => other !== id && other.toLowerCase() === id.toLowerCase()); }

  has(id) { return this.sources.has(id); }
  keySet(id) { return existsSync(this.keyFile(id)); }

  // 仅供本机持有机发上游请求：没有 Key 是 null。
  readSecret(id) {
    try { return readFileSync(this.keyFile(id), 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  writeSecret(id, key) {
    mkdirSync(this.secrets, { recursive: true, mode: 0o700 });
    chmodSync(this.secrets, 0o700);
    const file = this.keyFile(id), temporary = `${file}.tmp`;
    writeFileSync(temporary, key, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  }

  // 新建或更新（同 id 即更新）。`apiKeyAction`：keep（默认）、set（须给 apiKey）、clear；`createOnly: true` 只许新建，id 已有就拒绝（原配置与 Key 不动）；`expectedRevision`（正整数）要求这个 id 现存且 configRevision 与之相等，否则抛 409（过期表单不覆盖，也不动 Key）。配置不合规则抛 TypeError，磁盘先于内存：写不下就什么也没变。
  save(config, { apiKeyAction = 'keep', apiKey, createOnly = false, expectedRevision } = {}) {
    const { source, problem } = normalizeSource(config);
    if (problem) throw new TypeError(problem);
    if (!KEY_ACTIONS.includes(apiKeyAction)) throw new TypeError(`apiKeyAction 须为 ${KEY_ACTIONS.join('、')} 之一`);
    if (apiKeyAction !== 'set' && apiKey !== undefined) throw new TypeError('apiKey 只能与 apiKeyAction 为 set 同用');
    const other = this.clash(source.id);
    if (other) throw new TypeError(`id 与已有的 ${other} 只差大小写`);
    if (typeof createOnly !== 'boolean') throw new TypeError('createOnly 须为布尔');
    if (createOnly && this.sources.has(source.id)) throw new TypeError(`id ${source.id} 已存在，新建不会覆盖已有的来源与 Key`);
    if (expectedRevision !== undefined) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new TypeError('expectedRevision 须为正整数');
      if (this.sources.get(source.id)?.configRevision !== expectedRevision) throw Object.assign(new Error('来源已被修改或删除，请刷新后重试'), { status: 409 });
    }
    const key = apiKeyAction === 'set' ? normalizeApiKey(apiKey) : null, fresh = !this.sources.has(source.id);
    const entry = { ...source, configRevision: (this.sources.get(source.id)?.configRevision ?? 0) + 1, updatedAt: this.now() };
    // 密文先于配置：写不下或删不掉就什么配置也没变；配置写不下时，新建的 Source 不留下刚写的密文。
    if (key !== null) this.writeSecret(source.id, key);
    else if (apiKeyAction === 'clear') rmSync(this.keyFile(source.id), { force: true });
    try { this.persist(new Map(this.sources).set(source.id, entry)); } catch (error) {
      if (key !== null && fresh) rmSync(this.keyFile(source.id), { force: true });
      throw error;
    }
    this.sources.set(source.id, entry);
    return this.toPublicRecord(source.id);
  }

  // 返回被删的公共摘要；没有这个 id 返回 null。
  delete(id) {
    const old = this.sources.has(id) ? this.toPublicRecord(id) : null;
    if (!old) return null;
    rmSync(this.keyFile(id), { force: true });   // 先删密文：删不掉时配置还在，重试能再清一遍
    const next = new Map(this.sources);
    next.delete(id);
    this.persist(next);
    this.sources = next;
    return old;
  }

  // 公共摘要：配置 + keySet，绝不含 Key。
  toPublicRecord(id) {
    const entry = this.sources.get(id);
    return entry ? { ...structuredClone(entry), keySet: this.keySet(id) } : null;
  }

  list() { return [...this.sources.keys()].map(id => this.toPublicRecord(id)); }
}

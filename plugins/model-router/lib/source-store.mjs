// Sources 的本机存储：非密配置在 sources.json（临时文件 + rename 原子写回），API Key 单独在 source-secrets/<id>.key（目录 0700、文件 0600）。
// 密文不进 sources.json、记录、日志与错误文本；对外只有 `keySet`，原 Key 只能经 readSecret 给持有机发上游请求用。方法都是同步的，一次一件。
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ID, normalizeApiKey, normalizeSource } from './protocols.mjs';

const message = error => String(error?.message ?? error).slice(0, 200);
const KEY_ACTIONS = ['keep', 'set', 'clear'];
// 文件系统错误的 message 带完整路径：只留错误码，转成固定文案。
const guarded = (what, work) => {
  try { return work(); } catch (error) { throw new Error(`${what}（${error?.code ?? 'IO_ERROR'}）`); }
};

export class SourceStore {
  constructor(dir, { now = Date.now, log = () => {} } = {}) {
    Object.assign(this, { now, log });
    this.file = join(dir, 'sources.json');
    this.secrets = join(dir, 'source-secrets');
    this.sources = new Map();   // id → { ...规整后的配置, configRevision, updatedAt, incarnation }（incarnation 见 save）
    this.retired = new Map();   // 小写 id → 已删来源的最高 configRevision：同 id 重建从它往上续，旧确认卡不会撞上新来源的版本号
  }

  load() {
    let text;
    try { text = readFileSync(this.file, 'utf8'); } catch (error) {
      // 首次启动：空库（状态目录的路径上有文件，ENOTDIR，同样不可能有旧配置）。别的读不了的情况不能当空库，否则会撤下已有记录、覆写旧文件
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
      throw error;
    }
    const saved = JSON.parse(text);
    for (const [key, revision] of Object.entries(saved.retired ?? {})) {
      if (ID.test(key) && key === key.toLowerCase() && Number.isSafeInteger(revision) && revision > 0) this.retired.set(key, revision);
    }
    for (const [id, one] of Object.entries(saved.sources)) {
      const { configRevision, updatedAt, incarnation, ...config } = one, { source, problem } = normalizeSource(config);
      if (problem || source.id !== id || this.clash(id) || !Number.isSafeInteger(configRevision) || configRevision < 1 || !Number.isSafeInteger(updatedAt) || (incarnation !== undefined && !ID.test(incarnation))) {
        this.log(`sources.json 里的 ${id} 不合规则，忽略：${problem ?? '版本、时间、incarnation 或 id 不合规'}`);
        continue;
      }
      this.sources.set(id, { ...source, configRevision, updatedAt, ...(incarnation === undefined ? {} : { incarnation }) });
    }
  }

  persist(next, retired = this.retired) {
    guarded('写入本地来源配置失败', () => {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const temporary = `${this.file}.tmp`;
      const body = { version: 1, sources: Object.fromEntries(next), ...(retired.size ? { retired: Object.fromEntries(retired) } : {}) };
      writeFileSync(temporary, `${JSON.stringify(body)}\n`, { mode: 0o600 });
      renameSync(temporary, this.file);
    });
  }

  removeSecret(id) {
    const file = this.keyFile(id);
    guarded('删除本地 API Key 失败', () => rmSync(file, { force: true }));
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
  // 文件系统错误的 message 带完整路径（会进探测的 lastError）：除了不存在，一律只留错误码。
  readSecret(id) {
    const file = this.keyFile(id);
    try { return readFileSync(file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw Object.assign(new Error(`读取本地 API Key 失败（${error.code ?? 'IO_ERROR'}）`), { code: error.code });
    }
  }

  writeSecret(id, key) {
    const file = this.keyFile(id), temporary = `${file}.tmp`;
    guarded('写入本地 API Key 失败', () => {
      mkdirSync(this.secrets, { recursive: true, mode: 0o700 });
      chmodSync(this.secrets, 0o700);
      writeFileSync(temporary, key, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, file);
    });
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
    const lower = source.id.toLowerCase(), nextRetired = new Map(this.retired);
    nextRetired.delete(lower);   // 重建后 live 条目已承载更高版本，水位不必再留
    const nextRevision = Math.max(this.sources.get(source.id)?.configRevision ?? 0, this.retired.get(lower) ?? 0) + 1;
    if (!Number.isSafeInteger(nextRevision)) throw new TypeError('来源版本号已达上限');
    // incarnation：这条来源的这一次「出生」，作为空间模型服务提供时的身份（服务 ID 由它派生）。新建时生成，之后的保存、重启、开关切换都不变；
    // 删掉后同 id 重建是新的一次出生，生成新的，旧授权不会落到新来源上。0.8.0 之前建的来源没有，第一次保存时补上。
    const incarnation = (fresh ? null : this.sources.get(source.id).incarnation) ?? randomUUID();
    const entry = { ...source, configRevision: nextRevision, updatedAt: this.now(), incarnation };
    // 密文先于配置：写不下或删不掉就什么配置也没变（effects: none）；配置写不下时，新建的 Source 回滚刚写的密文：回滚成功仍是 none，其余动过 Key 的都是 unknown。
    try {
      if (key !== null) this.writeSecret(source.id, key);
      else if (apiKeyAction === 'clear') this.removeSecret(source.id);
    } catch (error) { throw Object.assign(error, { effects: 'none' }); }
    try { this.persist(new Map(this.sources).set(source.id, entry), nextRetired); } catch (error) {
      let untouched = apiKeyAction === 'keep';
      if (key !== null && fresh) try { this.removeSecret(source.id); untouched = true; } catch {}
      throw Object.assign(error, { effects: untouched ? 'none' : 'unknown' });
    }
    this.sources.set(source.id, entry);
    this.retired = nextRetired;
    return this.toPublicRecord(source.id);
  }

  // 返回被删的公共摘要；没有这个 id 返回 null。
  delete(id) {
    const old = this.sources.has(id) ? this.toPublicRecord(id) : null;
    if (!old) return null;
    this.removeSecret(id);   // 先删密文：删不掉时配置还在，重试能再清一遍
    const next = new Map(this.sources), nextRetired = new Map(this.retired), lower = id.toLowerCase();
    next.delete(id);
    nextRetired.set(lower, Math.max(this.retired.get(lower) ?? 0, old.configRevision));
    this.persist(next, nextRetired);
    this.sources = next;
    this.retired = nextRetired;
    return old;
  }

  // 公共摘要：配置 + keySet，绝不含 Key（incarnation 也不在其中，见 incarnation()）。
  toPublicRecord(id) {
    const entry = this.sources.get(id);
    if (!entry) return null;
    const { incarnation, ...rest } = structuredClone(entry);
    return { ...rest, keySet: this.keySet(id) };
  }

  // 作为空间模型服务提供时的 incarnation；没有这个 id 或还没生成是 null。
  incarnation(id) { return this.sources.get(id)?.incarnation ?? null; }

  list() { return [...this.sources.keys()].map(id => this.toPublicRecord(id)); }
}

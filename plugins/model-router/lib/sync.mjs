// 无中心的策略同步：每台节点只写自己的一条 model-router/policy@1 记录（key `node`），spec 是本机已应用的完整快照；
// 还没有策略的节点也发布记录，spec 是 `{ version: null, groups: {} }`（让管理页找得到它、能存第一份），这样的记录一律忽略。
// 看到任何记录的版本严格高于本机已应用的、且结构合法，就生效、落盘 policy.json、把同一个 version 原样抄进本机记录
// （不升 generation、不改 editor），所以编辑者离线后新上线的机器也能从任一存活节点拿到最新策略，且不会引起写入风暴。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { POLICY, compare, validateGemini, validateGroups, validateSnapshot, validateVersion } from './policy.mjs';

export const KEY = 'node';
export const REFRESH_MS = 60_000;
const MACHINE = 'coda/machine@1';
const message = error => String(error?.message ?? error).slice(0, 200);

export class PolicySync {
  // `summary()`：本机冷却项数等摘要；`onApplied(snapshot)`：新策略生效后。
  constructor(coda, { now = Date.now, log = () => {}, refreshMs = REFRESH_MS, summary = () => ({ cooldowns: 0 }), onApplied = () => {} } = {}) {
    Object.assign(this, { coda, now, log, refreshMs, summary, onApplied });
    this.applied = null;          // 本机已应用的快照 { version, groups, gemini? }；只整个换掉，不原地改（进行中的请求冻结的就是它）
    this.maxGeneration = 0;       // 已应用的与 watch 见过的所有记录中最大的 generation
    this.machineId = null; this.machineName = null;
    this.writing = Promise.resolve(); this.written = null; this.failed = false;
    this.watching = null; this.timer = null; this.stopped = false;
  }

  async start() {
    this.dir = this.coda.plugin.state;
    this.applied = this.load();
    this.maxGeneration = this.applied?.version.generation ?? 0;
    if (this.applied) this.onApplied(this.applied);
    await this.readMachine();
    this.watching = await this.coda.watch(POLICY, change => this.observe(change));
    this.timer = setInterval(() => this.refresh(), this.refreshMs);
    this.timer.unref?.();
    this.flush();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.watching?.dispose();
    await this.writing;
  }

  load() {
    if (!this.dir) return null;
    let text;
    try { text = readFileSync(join(this.dir, 'policy.json'), 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') this.log(`policy.json 读不了，忽略：${message(error)}`);
      return null;
    }
    try {
      const saved = JSON.parse(text), problem = validateSnapshot(saved);
      if (!problem) return saved;
      this.log(`policy.json 不合规则，忽略：${problem}`);
    } catch (error) { this.log(`policy.json 损坏，忽略：${message(error)}`); }
    return null;
  }

  // 原子落盘；失败就抛。
  persist() {
    if (!this.dir) return;
    mkdirSync(this.dir, { recursive: true });
    const temporary = join(this.dir, 'policy.json.tmp');
    writeFileSync(temporary, JSON.stringify(this.applied));
    renameSync(temporary, join(this.dir, 'policy.json'));
  }

  async readMachine() {
    try {
      const machine = (await this.coda.list(MACHINE, { scope: 'local' })).find(entry => entry?.local);
      if (typeof machine?.id === 'string' && machine.id) {
        this.machineId = machine.id;
        this.machineName = typeof machine.spec?.name === 'string' ? machine.spec.name : null;
      }
    } catch (error) { this.log(`读不到本机的机器记录：${message(error)}`); }
  }

  adopt({ version, groups, gemini }) {
    this.applied = { version: structuredClone(version), groups: structuredClone(groups), ...(gemini === undefined ? {} : { gemini: structuredClone(gemini) }) };
    this.maxGeneration = Math.max(this.maxGeneration, version.generation);
    this.onApplied(this.applied);
  }

  // 任何一条记录（含本机自己的回声）。
  observe({ type, entry }) {
    if (this.stopped || type === 'DELETED') return;
    try {
      const spec = entry?.spec;
      if (spec?.version === null) return;   // 还没有策略的节点的记录
      const bad = validateVersion(spec?.version);
      if (bad) { this.log(`记录 ${entry?.id} 的版本不合规则，忽略：${bad}`); return; }
      this.maxGeneration = Math.max(this.maxGeneration, spec.version.generation);
      if (compare(spec.version, this.applied?.version) <= 0) return;
      const problem = validateSnapshot(spec);
      if (problem) { this.log(`记录 ${entry.id} 的策略不合规则，忽略：${problem}`); return; }
      this.adopt(spec);
      try { this.persist(); } catch (error) { this.log(`policy.json 写不下：${message(error)}`); }
      this.flush();
    } catch (error) { this.log(`处理策略记录出错：${message(error)}`); }
  }

  // 本机记录：spec 是已应用的快照（还没有策略时是 `{ version: null, groups: {} }`），status 是同步摘要（不含密钥与请求内容）。写入排队，一次一条；回答这一次的失败（成功为 null）。
  flush() {
    const write = this.writing.then(async () => {
      if (this.stopped) return null;
      const { version, groups, gemini } = this.applied ?? { version: null, groups: {} }, summary = this.summary();
      const status = { version, machine: this.machineName, refreshedAt: this.now(), cooldowns: summary.cooldowns };
      try {
        await this.coda.put({ kind: POLICY, key: KEY }, { spec: { version, groups, ...(gemini === undefined ? {} : { gemini }) }, status });
        this.written = this.digest();
        this.failed = false;
        return null;
      } catch (error) { this.failed = true; this.log(`写本机策略记录失败：${message(error)}`); return error; }
    });
    this.writing = write;
    return write;
  }

  digest() { return JSON.stringify([this.applied?.version, this.machineName, this.summary().cooldowns]); }

  // 定时：摘要变了（或上次写失败）才写，所以冷却不变时记录不动。
  refresh() {
    if (this.failed || this.digest() !== this.written) return this.flush();
    return this.writing;
  }

  // `gemini`：不给保留已应用的映射，null 清掉（回到默认映射）。
  async save({ groups, base, gemini }) {
    const bad = validateGroups(groups) ?? (gemini === undefined || gemini === null ? null : validateGemini(gemini));
    if (bad) throw this.error('invalid_input', bad);
    if (base !== undefined && base !== null) {
      const problem = validateVersion(base);
      if (problem) throw this.error('invalid_input', `base：${problem}`);
    }
    if (!this.machineId) await this.readMachine();
    if (!this.machineId) throw this.error('unavailable', '读不到本机的稳定机器 ID，暂时不能保存');
    const current = this.applied?.version ?? null;
    if (base !== undefined && compare(base, current) !== 0) throw this.error('conflict', '本机的策略已经变了，请刷新后重试');
    const mapping = gemini === undefined ? this.applied?.gemini : gemini ?? undefined;
    const snapshot = { version: { generation: this.maxGeneration + 1, editor: this.machineId }, groups, ...(mapping === undefined ? {} : { gemini: mapping }) };
    const problem = validateSnapshot(snapshot);
    if (problem) throw this.error('invalid_input', problem);
    this.adopt(snapshot);
    let disk = null;
    try { this.persist(); } catch (error) { disk = error; this.log(`policy.json 写不下：${message(error)}`); }
    const record = await this.flush();
    if (disk || record) {
      const failed = [disk && `policy.json 没写下（${message(disk)}），重启后会退回旧策略`, record && `没写进本机记录（${message(record)}），别的机器暂时拿不到，会在后台重试`].filter(Boolean);
      throw this.coda.error('write_failed', `新策略 ${snapshot.version.generation} 已在本机内存生效，但${failed.join('；')}`, { effects: 'some' });
    }
    return { version: snapshot.version };
  }

  error(code, text) { return this.coda.error(code, text, { effects: 'none' }); }
}

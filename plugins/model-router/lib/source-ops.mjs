// 模型来源给 Agent 用的几项：
//   · coda.self 的 source-list（能力 list-sources）：空间里装了 model-router 的各台机器与它们的来源，只含非密摘要；
//   · 正式操作 model-router/policy@1 的 create-source、model-router/source@1 的 update：在持有机上做，经控制面发起、由人批准；Key 由批准的人在卡片上填，宿主交来时才是原值，
//     只写进密文文件（source-store.mjs），不进日志、结果与错误。
import { POLICY } from './policy.mjs';
import { projectSourceSummary } from './source-service.mjs';

const PLUGIN = 'model-router';
const PAGE_BYTES = 512 * 1024;   // source-list 一页的 JSON 字节预算：远低于 coda.self 回包的 1 MiB 上限
const message = error => String(error?.message ?? error).slice(0, 200);

// 旧版持有机发布的 lastError 可能带密文路径：路径段换成「…」。
// 先按 Node 文件系统错误的路径字段（`, open '…`）整行脱敏（路径被截断在 source-secrets 之前、或含另一种引号也不漏）；再兜底：引号包裹的（目录名可含空格与另一类引号，缺闭合引号的也算）和无引号的路径。
const FS_PATH = /(,\s*(?:open|read|stat|lstat|scandir|unlink|rename|mkdir|chmod|access)\s+)(['"])[^\r\n]*/gi;
const PATH = /'[^'\r\n]*(?:source-secrets|\.key)[^'\r\n]*'?|"[^"\r\n]*(?:source-secrets|\.key)[^"\r\n]*"?|(?:[A-Za-z]:)?[\\/][^\s'"]*(?:source-secrets|\.key)[^\s'"]*/g;
const scrub = text => typeof text === 'string' ? text.replace(FS_PATH, '$1$2…$2').replace(PATH, found => /['"]/.test(found[0]) ? `${found[0]}…${found[0]}` : '…') : text;

export class SourceOps {
  // `router`：ModelRouter；`pageBytes`：source-list 一页的字节预算。
  constructor(router, { pageBytes = PAGE_BYTES } = {}) { Object.assign(this, { router, pageBytes }); }

  fail(code, text, effects = 'none') { return this.router.coda.error(code, text, { effects }); }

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

  // 先按机器 ID，再按名称（忽略大小写）精确匹配。
  async resolveHolder(input) {
    const holders = await this.holders();
    if (typeof input !== 'string') throw this.fail('invalid_input', 'holder 须为字符串（持有机的名称或机器 ID）');
    const named = list => list.map(holder => `${holder.name}（${holder.machine}）`).join('、');
    let found = holders.filter(holder => holder.machine === input);
    if (!found.length) found = holders.filter(holder => holder.name.toLowerCase() === input.toLowerCase());
    if (!found.length) throw this.fail('not_found', `没有这台持有机：${input}；当前可用：${named(holders) || '无'}`);
    if (found.length > 1) throw this.fail('invalid_input', `有多台持有机叫 ${input}：${named(found)}；请改用机器 ID 指定`);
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
    const chosen = all ? holders : [await this.resolveHolder(holder)];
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

  // 新建：已有同 id（含只差大小写）的拒绝，不覆盖。
  create({ apiKey, ...config }) {
    return this.saved(this.router.sources.save(config, { createOnly: true, ...(apiKey === undefined ? {} : { apiKeyAction: 'set', apiKey }) }));
  }

  // 改 `record` 那条：没写的照旧；apiKey 写 null 是清掉。
  async update({ apiKey, ...changes }, record) {
    const { sources } = this.router, id = sources.find(record)?.id;
    const done = id === undefined ? null : await this.saved(sources.change(id, changes, apiKey === undefined ? {} : apiKey === null ? { apiKeyAction: 'clear' } : { apiKeyAction: 'set', apiKey }));
    if (!done) throw this.fail('not_found', `没有这条来源：${record.id}`);
    return done;
  }

  // 存下的那条的非密摘要（没有这条是 null）；存不下的写明原因，和到底改了没有。
  async saved(work) {
    try {
      const entry = await work;
      return entry && { recordId: entry.recordId, ...projectSourceSummary(entry) };
    } catch (error) {
      if (error instanceof TypeError) throw this.fail('invalid_input', message(error));
      if (error.effects === 'none') throw this.fail('write_failed', message(error));
      throw this.fail(error.persisted ? 'publish_failed' : 'write_failed', `${error.persisted ? '来源已经存下，但没能发布记录' : '写入来源时出错，可能已经改了一部分'}（${message(error)}）；请在这台机器的管理页核对，不要直接重试`, 'unknown');
    }
  }
}

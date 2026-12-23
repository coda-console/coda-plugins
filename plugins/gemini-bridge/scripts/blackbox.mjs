import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { diagnosticEvent } from './events.mjs';

// 黑匣子：每个逻辑轮一个目录，内含一份 record.json。只有插件模块进程写入。
// 清除与淘汰删掉整个目录，目录名不复用，旧轮迟到的写入因此落空，不会把记录建回来。
const maxTurn = 1024 * 1024;
const maxTotal = 32 * maxTurn;
const maxTurns = 100;
const maxAge = 7 * 24 * 60 * 60_000;

const folder = root => join(root, 'blackbox');
const failure = root => join(root, 'blackbox-error');
const names = root => {
  try { return readdirSync(folder(root)).sort(); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

// 超限时先截回答全文，仍超出再从最早的非错误事件删起。
function serialize(record) {
  let text = JSON.stringify(record), over;
  while ((over = Buffer.byteLength(text) - maxTurn) > 0) {
    record.truncated = true;
    const { answer, events } = record;
    // 按回答序列化后的平均字节数折算要截的字数，中文和转义字符不会截过头。
    if (answer?.text) answer.text = answer.text.slice(0, Math.max(0,
      answer.text.length - Math.ceil(over * answer.text.length / Buffer.byteLength(JSON.stringify(answer.text)))));
    else events.splice(Math.max(0, events.findIndex(event => event.stage !== 'error')), 1);
    text = JSON.stringify(record);
  }
  return text;
}

// 写盘失败只留给资源页状态，任何方法都不向调用方抛错。
export function blackbox(root) {
  // 生成中的轮按生命周期保留。已结束的只缓存最近几轮，收取消指令和页面的最后回报。
  const live = new Map();
  function report(error) {
    try { writeFileSync(failure(root), new Date().toISOString() + ' ' + (error.code ?? error.name), { mode: 0o600 }); }
    catch {}
  }
  function save(id) {
    const { dir, record } = live.get(id);
    try {
      const temporary = join(dir, 'record.tmp');
      writeFileSync(temporary, serialize(record), { mode: 0o600 });
      renameSync(temporary, join(dir, 'record.json'));
    } catch (error) {
      if (existsSync(dir)) report(error);
    }
    prune();
  }
  function prune() {
    // 生成中的轮不参与淘汰。
    const active = new Set([...live.values()].filter(({ record }) => !record.outcome).map(({ dir }) => basename(dir)));
    try {
      const records = names(root).map(name => ({ name, size:
        statSync(join(folder(root), name, 'record.json'), { throwIfNoEntry: false })?.size ?? 0 }));
      let count = records.length, total = records.reduce((sum, record) => sum + record.size, 0);
      // 目录名以开始时间打头，从最旧的删起。
      for (const { name, size } of records) {
        if (Date.now() - parseInt(name, 10) <= maxAge && count <= maxTurns && total <= maxTotal) break;
        if (active.has(name)) continue;
        rmSync(join(folder(root), name), { recursive: true, force: true });
        count--;
        total -= size;
      }
    } catch (error) { report(error); }
  }
  function add(id, raw) {
    const record = live.get(id)?.record;
    const event = record && diagnosticEvent(raw);
    if (!event) return;
    const { at = Date.now(), answer, version, tab, generation, ...entry } = event;
    if (answer) record.answer = { sensitive: true, text: answer };
    if (version) record.versions.script = version;
    if (tab) Object.assign(record, { tab, generation });
    if (entry.stage === 'error') entry.during ??= record.events.findLast(item => item.stage !== 'error')?.stage;
    record.events.push({ at: new Date(at).toISOString(), ...entry });
    // 页面事件随下一条回报到达，按发生时间归位。
    record.events.sort((a, b) => a.at.localeCompare(b.at));
    save(id);
  }
  prune();
  return {
    prune,
    add,
    open(fields, gateway) {
      const id = randomUUID(), now = Date.now();
      const dir = join(folder(root), now + '-' + id);
      try { mkdirSync(dir, { recursive: true, mode: 0o700 }); }
      catch (error) { report(error); }
      live.set(id, { dir, record: {
        v: 1, turn: id, startedAt: new Date(now).toISOString(), ...fields, versions: { plugin: manifest.version, gateway },
        answer: null,
        // 留给原始网络响应，尚未采集。
        networkResponse: { type: 'google-network-response', sensitive: true, body: null },
        outcome: null, truncated: false, events: [],
      } });
      save(id);
      return id;
    },
    finish(id, outcome) {
      const record = live.get(id)?.record;
      if (!record) return;
      record.outcome = outcome;
      add(id, { stage: 'end', result: outcome.result });
      const ended = [...live].filter(([, entry]) => entry.record.outcome);
      for (const [old] of ended.slice(0, -8)) live.delete(old);
    },
  };
}

export function summary(root) {
  let count = 0, error;
  try { error = readFileSync(failure(root), 'utf8'); }
  catch {}
  try { count = names(root).length; }
  catch (failed) { error ??= failed.code; }
  return { count, error };
}

export function clearBlackbox(root) {
  const trash = folder(root) + '.cleared-' + randomUUID();
  try { renameSync(folder(root), trash); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  // 改名前已解析到旧目录的写入可能在删除途中落进来。
  rmSync(trash, { recursive: true, force: true, maxRetries: 3 });
  rmSync(failure(root), { force: true });
}

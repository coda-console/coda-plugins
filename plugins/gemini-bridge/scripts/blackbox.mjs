import { createHash, randomUUID } from 'node:crypto';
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

// 逐字比较网络正文与 DOM 读数，留下差异的位置。不影响选源。
function compare(network, dom) {
  const result = { type: 'network-dom-comparison', sensitive: true, same: network === dom,
    lengths: { network: network.length, dom: dom.length } };
  if (result.same) return result;
  let at = 0;
  while (at < network.length && network[at] === dom[at]) at++;
  const near = text => text.slice(Math.max(0, at - 40), at + 40);
  return { ...result, at, network: near(network), dom: near(dom) };
}

// 长字符串和长数组换成占位说明。events 列表本身不换，error 事件逐条留下。
const brief = (key, value) => key !== 'events' && (typeof value === 'string' || Array.isArray(value)) && value.length > 1024
  ? `已截断，原长度 ${value.length}` : value;

const fits = text => Buffer.byteLength(text) <= maxTurn;
// 核心字段只认标量，文本截到给定长度，对象和数组丢掉。
const clip = (value, width) => typeof value === 'string' ? value.slice(0, width) : typeof value === 'object' ? undefined : value;
const pick = (source, keys, width) => Object.fromEntries(keys.map(key => [key, clip(source[key], width)]));

// 能截的都截完仍超限：先换占位，还放不下就只留核心字段。
function fallback(record) {
  const text = JSON.stringify(record, brief);
  if (fits(text)) return text;
  const { versions, outcome, events } = record;
  // 错误摘要能全留就全留，放不下先缩短字段，再从中间省略，留最早和最晚的。
  for (let keep = events.length, width = 200;;) {
    const head = Math.ceil(keep / 2);
    const core = JSON.stringify({
      ...pick(record, ['v', 'turn', 'startedAt'], 200),
      versions: pick(versions, ['plugin', 'gateway', 'script'], 200),
      outcome: outcome && pick(outcome, ['result', 'toolsDelivered'], 200),
      truncated: true,
      omittedErrors: events.length - keep || undefined,
      events: [...events.slice(0, head), ...events.slice(events.length - keep + head)]
        .map(event => pick(event, ['at', 'stage', 'layer', 'during', 'code', 'status', 'text'], width)),
    });
    if (fits(core)) return core;
    if (width > 40) width = 40;
    else if (keep > 1) keep >>= 1;
    else return JSON.stringify({ truncated: true, outcome: clip(outcome?.result, 40), errors: events.length });
  }
}

// 超限时依次截下行原始帧、网络思考、网络正文、回答全文和新传输的错误，仍超出再从最早的非错误事件删起。
function serialize(record) {
  let text = JSON.stringify(record), over;
  while ((over = Buffer.byteLength(text) - maxTurn) > 0) {
    record.truncated = true;
    const { answer, events, networkResponse: { body } } = record;
    // 错误列表从后面删到只剩首项，再截首项的两组码。
    const first = body?.errors?.[0];
    const [owner, key, keep = 0] = [[body, 'frames'], [body, 'thoughts'], [body, 'text'], [answer, 'text'],
      [body, 'errors', 1], [first, 'codes'], [first, 'bardErrorCodes']]
      .find(([item, name, floor = 0]) => item?.[name]?.length > floor) ?? [];
    // 按序列化后的平均字节数折算要截的字数，中文和转义字符不会截过头。
    if (owner) {
      const value = owner[key];
      const cut = Math.ceil(over * value.length / Buffer.byteLength(JSON.stringify(value)));
      // 原始帧带累计全文，留最近的。
      owner[key] = key === 'frames' ? value.slice(cut) : value.slice(0, Math.max(keep, value.length - cut));
      if (owner !== answer && key !== 'frames') body.truncated = true;
    } else {
      const oldest = events.findIndex(event => event.stage !== 'error');
      if (oldest < 0) return fallback(record);
      events.splice(oldest, 1);
    }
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
    const { at = Date.now(), answer, network, delivery, version, tab, generation, ...entry } = event;
    if (answer) record.answer = { sensitive: true, text: answer };
    // 认领依据与会话头一样只留摘要。
    for (const [key, value] of Object.entries(network?.claim ?? {}))
      network.claim[key] = createHash('sha256').update(value).digest('hex').slice(0, 16);
    if (network) record.networkResponse.body = network;
    // 纠错或重新生成会在同一轮再来一次，前一次的选源和对比不能留给后一次。
    if (entry.stage === 'send' || entry.step === 'clicked') Object.assign(record, { networkComparison: null, delivery: null });
    if (delivery) record.delivery = delivery;
    // 只比较带完成标记、完整收到的网络正文。正文缺失或类型不对时投影后没有 text。
    if (entry.stage === 'complete' && answer && network?.status === 'captured' && network.completed && !network.truncated &&
        network.text !== undefined)
      record.networkComparison = compare(network.text, answer);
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
        // 发送前结束的轮和旧脚本没有网络捕获，两项保持为空。
        networkResponse: { type: 'google-network-response', sensitive: true, body: null },
        networkComparison: null,
        delivery: null,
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

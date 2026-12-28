// 落地台账与「合并回看」：需求交付（deliver.mjs）每合并一个仓记一条，按月（UTC）追加在插件状态目录的 merge-log/YYYY-MM.jsonl；
// 流程 merge-log 直接运行本文件，按时段列出自动合并和来历没有记录的条目。
// 同一本台账另记两类带 kind 的行：主 Agent 定了不改的评审项（piece.mjs）、真实环境验证的结论（deliver.mjs）。格式见 README「落地台账与合并回看」。
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { categoryNames, MERGE_POLICY, PREAUTHORIZED, releasedScopes } from './deliver-lib.mjs';
import { escapeDetails } from './details.mjs';

const UNRECORDED = 'unrecorded';
const KEEP_MONTHS = 12;
const NOTE_LIMIT = 4000;
const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/;
// date 所在的月份往前数 back 个月的文件名。
const monthFile = (date, back = 0) => `${new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back)).toISOString().slice(0, 7)}.jsonl`;

function logDir({ CODA_PLUGIN_STATE }) {
  if (!CODA_PLUGIN_STATE) throw new Error('这个版本的 Coda 没有提供插件状态目录（CODA_PLUGIN_STATE）');
  return join(CODA_PLUGIN_STATE, 'merge-log');
}
// 目录或文件还不存在按空处理，别的读错照常抛出。
const absent = (error, empty) => { if (error.code === 'ENOENT') return empty; throw error; };
const readText = path => { try { return readFileSync(path, 'utf8'); } catch (error) { return absent(error, ''); } };
const logFiles = dir => { try { return readdirSync(dir).filter(name => MONTH_FILE.test(name)).sort(); } catch (error) { return absent(error, []); } };

const isString = value => typeof value === 'string';
const isStrings = value => Array.isArray(value) && value.every(isString);
// 每类行各自的字段校验（成文与去重要用的）和去重键。合并行没有 kind；它的来历是 ORIGINS 里的一种，合并策略的还要有能解析成时间的到期时间。
const KINDS = {
  merge: {
    readable: entry => [entry.delivery, entry.title, entry.repo, entry.url, entry.mergeCommit, entry.origin].every(isString) && typeof entry.pr === 'number' && Object.hasOwn(ORIGINS, entry.origin)
      && (entry.until === undefined ? entry.origin !== MERGE_POLICY : isString(entry.until) && (entry.origin !== MERGE_POLICY || !Number.isNaN(Date.parse(entry.until))))
      && (entry.override === undefined || isString(entry.override?.reason) && isStrings(entry.override.openFindings))
      && (entry.releasedScopes === undefined || isStrings(entry.releasedScopes)),
    key: ({ delivery, repo, pr, mergeCommit }) => [delivery, repo, pr, mergeCommit],
  },
  declined: {
    readable: entry => [entry.run, entry.title, entry.develop, entry.finding, entry.findingTitle, entry.reason].every(isString),
    key: ({ run, finding }) => [run, finding],
  },
  verification: {
    readable: entry => [entry.delivery, entry.title, entry.note].every(isString) && ['yes', 'no'].includes(entry.choice) && typeof entry.attachments === 'number',
    key: ({ delivery }) => [delivery],
  },
};
const kindOf = ({ kind = 'merge' }) => kind;
// 版本认识、有时间、类别认识且这一类的字段类型都对。
const readable = entry => entry?.v === 1 && isString(entry.at) && !Number.isNaN(Date.parse(entry.at))
  && isString(kindOf(entry)) && Object.hasOwn(KINDS, kindOf(entry)) && KINDS[kindOf(entry)].readable(entry);

// 一份月份文件的内容：读得懂的条目，和读不懂的行数（不是 JSON、版本、类别或来历不认识、没有时间、字段类型不对）。空行不算。
export function parseLog(text) {
  const entries = [];
  let unreadable = 0;
  for (const line of text.split('\n').filter(line => line.trim())) {
    let entry;
    try { entry = JSON.parse(line); } catch { entry = null; }
    if (readable(entry)) entries.push(entry);
    else unreadable++;
  }
  return { entries, unreadable };
}
// 同一次合并、同一条定了不改的评审项、同一次交付的验证结论各只记一条。
export const keyOf = entry => JSON.stringify([kindOf(entry), ...KINDS[kindOf(entry)].key(entry)]);

// 需求交付台账里一个已合并成员的条目；approval 是它合并所依据的签署。
export function entryOf({ GITHUB_RUN_ID, TITLE }, member, approval) {
  const { ready, merge } = member, origin = approval?.origin, override = ready.reviewOverride;
  const released = origin?.kind === PREAUTHORIZED ? releasedScopes(approval.payload) : [];
  return { v: 1, at: merge.observedAt, delivery: GITHUB_RUN_ID, title: TITLE ?? '', member: member.id, name: member.name,
    repo: ready.repo, pr: ready.pr.number, url: ready.pr.url, base: merge.baseRef, head: merge.prHead, mergeCommit: merge.oid,
    origin: origin?.kind ?? UNRECORDED,
    ...origin?.kind === MERGE_POLICY && { until: origin.until },
    ...released.length && { releasedScopes: released },
    ...override && { override: { reason: override.reason, reworks: override.reworks, openFindings: override.openFindings.map(finding => finding.title) } } };
}

// 追加一条：这个月和上个月（按条目时间）的文件里已有同一个去重键就不再记。一条一次追加写，并发的运行互不覆盖；顺手删掉 12 个月以前的月份文件。
// 读不懂的行不算记过：同一条重放或补记时会补一条读得懂的。
export function append(dir, entry, now = new Date()) {
  const at = new Date(entry.at), path = join(dir, monthFile(at)), text = readText(path);
  const known = [text, readText(join(dir, monthFile(at, 1)))].some(found => parseLog(found).entries.some(other => keyOf(other) === keyOf(entry)));
  if (known) return;
  mkdirSync(dir, { recursive: true });
  // 上一次只写了半行时先换行，免得这一条接在坏行后面也读不懂。
  appendFileSync(path, `${text && !text.endsWith('\n') ? '\n' : ''}${JSON.stringify(entry)}\n`);
  for (const name of logFiles(dir).filter(name => name < monthFile(now, KEEP_MONTHS))) rmSync(join(dir, name), { force: true });
}

// 记一条。写不成不影响调用它的步骤：返回原因，写成（或早已记过）是空串。
function log(env, entry) {
  try {
    append(logDir(env), entry());
    return '';
  } catch (error) {
    return error.message;
  }
}
// 记下一个已合并的成员。
export const logMerge = (env, member, approval) => log(env, () => entryOf(env, member, approval));
// 记下块里主 Agent 定了不改的一条评审项，理由和时间取块状态里存的关闭决定；需求分支是 req/<监督开发运行 ID>。
export const logDeclined = (env, { title, branch }, { id, title: findingTitle, declined: { at, reason } }) => log(env, () => ({ v: 1, kind: 'declined', at,
  run: env.GITHUB_RUN_ID, title, develop: branch.replace(/^req\//, ''), finding: id, findingTitle, reason }));
// 记下需求交付的真实环境验证结论（verify 卡上通过校验的答复）。
export const logVerification = (env, { choice, note = '', attachments = [] }) => log(env, () => ({ v: 1, kind: 'verification', at: new Date().toISOString(),
  delivery: env.GITHUB_RUN_ID, title: env.TITLE, choice, attachments: attachments.length,
  note: [...note].length <= NOTE_LIMIT ? note : `${[...note].slice(0, NOTE_LIMIT).join('')}…（超过 ${NOTE_LIMIT} 字，已截断）` }));

export function readLog(dir) {
  return parseLog(logFiles(dir).map(name => readText(join(dir, name))).join('\n'));
}

const ORIGINS = {
  user: () => '用户批准',
  [PREAUTHORIZED]: ({ releasedScopes: released }) => `预授权${released ? `，放行了受保护范围：${categoryNames(released)}` : ''}`,
  [MERGE_POLICY]: ({ until }) => `合并策略（到期 ${until}）`,
  [UNRECORDED]: () => '⚠ 签署来历没有记录',
};
const oneLine = text => escapeDetails(text.replace(/[\r\n]+/g, ' '));
const minute = at => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function entryLines(entry) {
  const { repo, pr, url, mergeCommit, origin, override } = entry;
  const lines = [`- [${repo.split('/').slice(1).join('/')} #${pr}](${url}) · \`${mergeCommit.slice(0, 12)}\` · ${ORIGINS[origin](entry)}`];
  if (!override) return lines;
  const { reason, reworks, openFindings } = override;
  lines.push(`  - ⚠ 带问题放行${Number.isInteger(reworks) ? `（已返工 ${reworks} 轮）` : ''}，主 Agent 的理由：`,
    ...escapeDetails(reason).trim().split(/\r?\n/).map(line => `    > ${line}`),
    '  - 未关条目：', ...openFindings.map(title => `    - ${oneLine(title)}`));
  return lines;
}

// 回看结果：第一行是结论（只数预授权与合并策略两种自动来历），然后按交付分组、新的在前。
// 来历没有记录的另起一行计数、照样列出。all 时连用户批准的一起列。
// 记录时间晚于 now 的（机器时钟被往回调过）不进时段和计数，按同样的列不列规则单独列在最后。
export function report({ entries, unreadable }, { hours, all, now = Date.now() }) {
  const sorted = entries.filter(entry => kindOf(entry) === 'merge').toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const recent = sorted.filter(entry => Date.parse(entry.at) >= now - hours * 3_600_000 && Date.parse(entry.at) <= now);
  const future = sorted.filter(entry => Date.parse(entry.at) > now && (all || entry.origin !== 'user'));
  const automatic = recent.filter(entry => [PREAUTHORIZED, MERGE_POLICY].includes(entry.origin));
  const notByUser = recent.filter(entry => entry.origin !== 'user'), shown = all ? recent : notByUser;
  const unrecorded = notByUser.length - automatic.length;
  const deliveries = list => Map.groupBy(list, entry => entry.delivery);
  const overridden = automatic.filter(entry => entry.override).length;
  const lines = [automatic.length
    ? `过去 ${hours} 小时自动合并了 ${automatic.length} 个仓，属于 ${deliveries(automatic).size} 条交付，其中带问题放行 ${overridden} 个。`
    : `过去 ${hours} 小时没有自动合并。`];
  if (unrecorded) lines.push(`另有 ${unrecorded} 个仓的签署来历没有记录，单独标出。`);
  if (shown.length > notByUser.length) lines.push(`另有你批准的 ${shown.length - notByUser.length} 个一并列出。`);
  if (future.length) lines.push(`另有 ${future.length} 个仓的记录时间晚于现在（机器时钟可能被往回调过），不计入上面的时段，单独列出。`);
  for (const [delivery, list] of deliveries(shown)) {
    lines.push('', `### ${oneLine(list[0].title || delivery)}`, minute(list[0].at), '', ...list.flatMap(entryLines));
  }
  if (future.length) lines.push('', '### 记录时间晚于现在（不计入上面的时段）', ...future.flatMap(entry => ['', minute(entry.at), '', ...entryLines(entry)]));
  if (unreadable) lines.push('', `⚠ 台账里有 ${unreadable} 行读不懂，没有列出。`);
  return lines.join('\n');
}

if (import.meta.main) {
  const { HOURS, ALL, GITHUB_STEP_SUMMARY } = process.env;
  if (!/^[1-9]\d*$/.test(HOURS)) {
    console.error(`回看小时数（hours）须是正整数，现在是「${HOURS}」。`);
    process.exit(1);
  }
  const text = report(readLog(logDir(process.env)), { hours: Number(HOURS), all: ALL === 'true' });
  console.log(text);
  appendFileSync(GITHUB_STEP_SUMMARY, `${text}\n`);
}

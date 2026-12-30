// 核验的纯函数：选核验者、读自报、读核验结果并硬过滤、窄复核结算、两个判断（要不要处理、干净不干净），反例写成文字。条目与结论本身归 intent.mjs。不碰 git、gh、coda，测试直接引入。
import { detailsBlock } from './details.mjs';
import { allFine, answerProblems, line, missingItems, missingText } from './intent.mjs';

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim() !== '';
const LIMIT = 2000, words = value => typeof value === 'string' ? value.trim().slice(0, LIMIT) : '';

// 选核验者，依次看：发起时选的；会话链上 /canon 模式的「调研／核验」角色；核验组合里最具体的一行（`*`、agent、agent|model、agent|model|effort，各级都要等于作者的，作者的 Agent 按实现 ID 认）；角色模板第一套里的「调研／核验」。都没有是 null。
// 角色有几行时优先与作者不同 Agent 或不同模型的，没有就用第一行。
export function pickReviewer({ picked, modeRoles = [], reviewers = {}, templates = [], impl, session }) {
  if (picked?.agent) return picked;
  const own = [session?.agent, impl].filter(Boolean);
  const verifier = rows => {
    const found = (Array.isArray(rows) ? rows : []).filter(row => row?.role === 'verify' && row.who?.agent).map(({ who }) => who);
    return found.find(who => own.length && !own.includes(who.agent) || who.model && session?.model && who.model !== session.model) ?? found[0];
  };
  const level = key => key === '*' ? 0 : key.split('|').length;
  const row = Object.keys(reviewers ?? {}).filter(key => {
    const [agent, model, effort] = key.split('|');
    return reviewers[key]?.agent && (key === '*' || agent === impl && (!model || model === session?.model) && (!effort || effort === session?.effort));
  }).sort((a, b) => level(b) - level(a))[0];
  const rows = Array.isArray(templates) ? templates : [], first = rows.find(row => isText(row?.template))?.template;
  return verifier(modeRoles) ?? reviewers?.[row] ?? verifier(rows.filter(row => first && row?.template === first)) ?? null;
}

// 汇报里「### 自报未做与未验」那一节的正文，没有这一节或没写字是空串。
export const selfReported = report => (/^### 自报未做与未验[ \t]*\r?\n([\s\S]*?)(?=^#{1,3} |$(?![\s\S]))/m.exec(report ?? '')?.[1] ?? '').trim();

// 这次运行里用过的反例编号，连同已经解决、只剩计数的。新反例一律不能再用，否则分不清说的是哪一条。
export const usedIds = previous => Array.from({ length: previous?.numbered.C ?? 0 }, (_, i) => `C${i + 1}`);

// 回复里最后一个 canon-verify 代码块。items 是意图里的条目，required 是必须回答的编号，partial 见 answerProblems；earlier 是上次没解的反例，每条都要在 resolutions 里判一次；reservedIds 是新反例不能用的编号。
// 错误逐项列出，用来请核验者在同一会话里改正。缺 trigger、consequence、baseline 的反例不是格式错误：settle 把它降级。
export function readBlock(answer, { items, required, partial = false, earlier = [], reservedIds = [] }) {
  const block = [...String(answer ?? '').matchAll(/^```canon-verify[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm)].at(-1);
  if (!block) return { errors: ['回复末尾没有 canon-verify 代码块'] };
  let value;
  try { value = JSON.parse(block[1]); } catch (e) { return { errors: [`canon-verify 代码块不是合法的 JSON：${e.message}`] }; }
  if (!isObject(value)) return { errors: ['canon-verify 代码块须是一个 JSON 对象'] };
  const errors = [], need = (ok, text) => { if (!ok) errors.push(text); };
  const each = (key, check) => {
    if (!Array.isArray(value[key])) errors.push(`${key} 须是数组，没有就写 []`);
    else value[key].forEach((item, i) => isObject(item) ? check(item, `${key}[${i}]`) : errors.push(`${key}[${i}] 须是对象`));
  };
  const answered = new Set();
  each('items', (item, at) => {
    need(items.some(({ id }) => id === item.id), `${at}.id 须是意图里的编号，1 到 ${items.length}`);
    need(!answered.has(item.id), `${at}.id 的编号 ${item.id} 重复了，每条只答一次`);
    answered.add(item.id);
    for (const problem of answerProblems(item, partial)) errors.push(`${at}.${problem}`);
  });
  const left = required.filter(id => !answered.has(id));
  need(!left.length, `items 缺第 ${left.join('、')} 条，每条恰好答一次`);
  const reserved = new Set(reservedIds), seen = new Set();
  each('counterexamples', (c, at) => {
    const own = words(c.id);
    need(!reserved.has(own), `${at}.id 的编号 ${own} 已经被以前的反例占用：新发现保留内容、换一个没用过的编号；说的就是以前那一条，就从这里去掉，上次没解的只在 resolutions 里判`);
    need(!own || !seen.has(own), `${at}.id 的编号 ${own} 在这个数组里重复了，每条各用一个编号`);
    seen.add(own);
    need(isText(c.title), `${at}.title 须非空`);
  });
  each('recordOnly', (r, at) => need(isText(r.title), `${at}.title 须非空`));
  const judged = Array.isArray(value.resolutions) ? value.resolutions : [];
  for (const { id } of earlier) {
    const found = judged.filter(r => r?.id === id);
    need(found.length === 1 && ['resolved', 'open'].includes(found[0].status) && isText(found[0].evidence), `resolutions 须对 ${id} 恰有一条：status 为 resolved 或 open，evidence 写依据`);
  }
  return { errors, value };
}

// 一次核验落成的结论。previous 是上一次的（没有是首次核验）；没重新回答的条目保留原来的结论与它的提交，绝不盖掉。
// 上次没解的反例只在明确判 resolved 时才算解决；新列的接着原来的编号往下排，绝不因为编号相同就丢掉（撞号由 readBlock 拦下）；只留档的跨次累计。
// 硬过滤：trigger、consequence、baseline 缺一个的反例降级到只留档的 recordOnly，附上原因。
const PROOF = ['trigger', 'consequence', 'baseline'];
export function settle(value, { items, head, previous = null }) {
  const results = items.flatMap(({ id, text }) => {
    const answer = value.items.find(item => item.id === id), kept = previous?.results.find(result => result.id === id);
    return answer ? [{ id, text, result: answer.result, ran: words(answer.ran), saw: words(answer.saw), at: head, screenshots: (answer.screenshots ?? []).filter(isText) }] : kept ? [kept] : [];
  });
  const proven = c => PROOF.every(key => isText(c[key])), judged = new Map((value.resolutions ?? []).map(r => [r?.id, r]));
  let last = previous?.numbered.C ?? 0;
  const counterexamples = [...(previous?.counterexamples ?? []).filter(({ id }) => judged.get(id)?.status !== 'resolved').map(c => ({ ...c, ...judged.has(c.id) && { evidence: words(judged.get(c.id).evidence) } })),
    ...value.counterexamples.filter(proven).map(c => ({ id: `C${++last}`, title: words(c.title), location: words(c.location), trigger: words(c.trigger), consequence: words(c.consequence), baseline: words(c.baseline) }))];
  const recordOnly = [...previous?.recordOnly ?? [], ...value.recordOnly.map(r => ({ title: words(r.title), location: words(r.location), note: words(r.note) })),
    ...value.counterexamples.filter(c => !proven(c)).map(c => ({ title: words(c.title), location: words(c.location),
      note: [`缺少 ${PROOF.filter(key => !isText(c[key])).join('、')}，按未证实降级`, ...PROOF.map(key => words(c[key]))].filter(Boolean).join('；') }))]
    .filter((r, i, all) => all.findIndex(o => o.title === r.title && o.location === r.location) === i);
  return { results, counterexamples, recordOnly, numbered: { C: last } };
}

// 要不要主 Agent 处理：有没做到的条目，或没解的反例。没验到的不让作者返工。
export const needsWork = ({ intent, verify }) => missingItems(intent, verify.results).length > 0 || verify.counterexamples.length > 0;
// 干净：核验的就是现在的提交，每条都是做到（或不在这次范围），也没有没解的反例。不改（拒修）的反例仍列着，所以也不干净。
export const isClean = ({ intent, verify, head }) => Boolean(verify) && verify.head === head && allFine(intent, verify.results) && !verify.counterexamples.length;

// —— 写成文字 ——
export const counterexamplesText = list => list.map(c => [`- **${c.id}** ${line(c.title)}${c.location ? `（\`${c.location}\`）` : ''}`, `  - 触发：${line(c.trigger)}`,
  `  - 后果：${line(c.consequence)}`, `  - 基线对照：${line(c.baseline)}`, c.evidence && `  - 复核：${line(c.evidence)}`].filter(Boolean).join('\n')).join('\n');
// 要处理的：没做到的条目与没解的反例。没验到的与只留档的绝不进这里。
export const workText = ({ intent, verify }) => [missingItems(intent, verify.results).length && `### 没做到的条目\n${missingText(intent, verify.results)}`,
  verify.counterexamples.length && `### 反例\n${counterexamplesText(verify.counterexamples)}`].filter(Boolean).join('\n\n');
export const recordText = list => list.length ? detailsBlock(`仅留档观察（不触发返工），${list.length} 条`,
  list.map(r => `- ${line(r.title)}${r.location ? `（\`${r.location}\`）` : ''}${r.note ? `：${line(r.note)}` : ''}`).join('\n')) : '';

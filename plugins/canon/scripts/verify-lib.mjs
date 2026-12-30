// 取证核验的纯函数：选核验者、读自报、读核验结果并硬过滤、窄复核结算、写成给主 Agent、PR 与批准卡的文字。不碰 git、gh、coda，测试直接引入。
import { detailsBlock, escapeDetails } from './details.mjs';

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim() !== '';
const isCount = value => value === undefined || value === null || Number.isInteger(value) && value >= 0;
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

// 这次运行里用过的编号：没解的、机主放行过的，以及已经解决、只剩计数的。新条目一律不能再用，否则分不清说的是哪一条。
export const usedIds = previous => previous ? [...new Set([...['wordDeviations', 'counterexamples', 'waived'].flatMap(key => (previous[key] ?? []).map(item => item.id)),
  ...['W', 'C'].flatMap(prefix => Array.from({ length: previous.numbered?.[prefix] ?? 0 }, (_, i) => `${prefix}${i + 1}`))])] : [];

// 回复里最后一个 canon-verify 代码块。earlier 是上次没解的条目（窄复核），每条都要在 resolutions 里判一次；reservedIds 是新条目不能用的编号，earlier 的自动算在内。
// 原话偏离的 source 说这句引自哪里：card 是机主确认过的卡片原文，chat 是根会话里机主说的话。写了就要写对，requireWordSource 时必须写。
// 错误逐项列出，用来请核验者在同一会话里改正。缺 trigger、consequence、baseline 的反例不是格式错误：sift 把它降级。
export function readBlock(answer, earlier = [], reservedIds = [], { requireWordSource = false } = {}) {
  const block = [...String(answer ?? '').matchAll(/^```canon-verify[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm)].at(-1);
  if (!block) return { errors: ['回复末尾没有 canon-verify 代码块'] };
  let value;
  try { value = JSON.parse(block[1]); } catch (e) { return { errors: [`canon-verify 代码块不是合法的 JSON：${e.message}`] }; }
  if (!isObject(value)) return { errors: ['canon-verify 代码块须是一个 JSON 对象'] };
  const errors = [], need = (ok, text) => { if (!ok) errors.push(text); };
  const { mainPath } = value;
  need(isObject(mainPath) && ['verified', 'unverified'].includes(mainPath.status), 'mainPath.status 须是 verified 或 unverified');
  need(isObject(mainPath) && isText(mainPath.summary), 'mainPath.summary 须写跑了什么、结果如何，或为何没验到');
  need((mainPath?.screenshots ?? []) instanceof Array && (mainPath?.screenshots ?? []).every(path => typeof path === 'string'), 'mainPath.screenshots 须是路径数组');
  const each = (key, check) => {
    if (!Array.isArray(value[key])) errors.push(`${key} 须是数组，没有就写 []`);
    else value[key].forEach((item, i) => isObject(item) ? check(item, `${key}[${i}]`) : errors.push(`${key}[${i}] 须是对象`));
  };
  const reserved = new Set([...reservedIds, ...earlier.map(item => item.id)]);
  const unused = () => { const seen = new Set(); return ({ id }, at) => {
    const own = words(id);
    if (!own) return;
    need(!reserved.has(own), `${at}.id 的编号 ${own} 已经被以前的条目占用：新发现保留内容、换一个没用过的编号；说的就是以前那一条，就从这里去掉，上次没解的只在 resolutions 里判`);
    need(!seen.has(own), `${at}.id 的编号 ${own} 在这个数组里重复了，每条各用一个编号`);
    seen.add(own);
  }; };
  const freshWord = unused(), freshCounter = unused();
  each('wordDeviations', (w, at) => {
    freshWord(w, at);
    need(isText(w.quote), `${at}.quote 须引机主原话或确认要求`);
    need(isText(w.detail), `${at}.detail 须写偏离或漏做的事实`);
    if (requireWordSource || w.source !== undefined) need(['card', 'chat'].includes(w.source), `${at}.source 须是 card（引自机主确认过的卡片原文）或 chat（引自根会话里机主说的话）`);
    need(isCount(w.expectedCount) && isCount(w.actualCount), `${at} 的 expectedCount、actualCount 须是非负整数或 null`);
  });
  each('counterexamples', (c, at) => { freshCounter(c, at); need(isText(c.title), `${at}.title 须非空`); });
  each('recordOnly', (r, at) => need(isText(r.title), `${at}.title 须非空`));
  if (earlier.length) {
    const judged = Array.isArray(value.resolutions) ? value.resolutions : [];
    for (const { id } of earlier) {
      const found = judged.filter(r => r?.id === id);
      need(found.length === 1 && ['resolved', 'open'].includes(found[0].status) && isText(found[0].evidence), `resolutions 须对 ${id} 恰有一条：status 为 resolved 或 open，evidence 写依据`);
    }
  }
  return { errors, value };
}

// 引文是不是机主的原话，只按空白归一后的包含关系定，不猜。truth：cardTexts 是机主确认过的卡片原文，agentOnlyTexts 是 Agent 写的分工、汇报与说明，hasRootThread 是读得到根会话。
// 说得过去是空串，否则是降级的原因。根会话的消息流程读不到，chat 只排除无根会话与只在 Agent 文字里出现的。
const norm = text => String(text ?? '').replace(/\s+/g, ' ').trim();
function wordProblem({ quote, source }, { cardTexts = [], agentOnlyTexts = [], hasRootThread = true }) {
  const said = norm(quote), within = texts => texts.some(text => norm(text).includes(said));
  if (within(cardTexts)) return source === 'chat' && !hasRootThread ? '写的来源是根会话，但这次运行读不到根会话' : '';
  if (within(agentOnlyTexts)) return '这句只出现在 Agent 写的分工、汇报或说明里，不是机主原话';
  if (source === 'chat') return hasRootThread ? '' : '写的来源是根会话，但这次运行读不到根会话';
  return `${source === 'card' ? '写的来源是机主确认过的卡片原文' : '没有写来源'}，卡片原文里找不到这句`;
}

// 硬过滤：来源对不上的原话偏离（给了 truth 才核对），与 trigger、consequence、baseline 缺一个的反例，降级到只留档的 recordOnly，附上原因。
const PROOF = ['trigger', 'consequence', 'baseline'];
export function sift({ mainPath, wordDeviations, counterexamples, recordOnly }, truth = null) {
  const proven = c => PROOF.every(key => isText(c[key]));
  const judged = wordDeviations.map(w => ({ w, problem: truth ? wordProblem(w, truth) : '' }));
  return {
    mainPath: { status: mainPath.status, summary: words(mainPath.summary), screenshots: (mainPath.screenshots ?? []).filter(isText) },
    wordDeviations: judged.filter(({ problem }) => !problem).map(({ w }) => ({ id: words(w.id), ...w.source && { source: w.source }, quote: words(w.quote), expectedCount: w.expectedCount ?? null, actualCount: w.actualCount ?? null, detail: words(w.detail) })),
    counterexamples: counterexamples.filter(proven).map(c => ({ id: words(c.id), title: words(c.title), location: words(c.location), trigger: words(c.trigger), consequence: words(c.consequence), baseline: words(c.baseline) })),
    recordOnly: [...recordOnly.map(r => ({ title: words(r.title), location: words(r.location), note: words(r.note) })),
      ...judged.filter(({ problem }) => problem).map(({ w, problem }) => ({ title: `「${words(w.quote)}」`, location: '', note: `按原话偏离报出，已降级：${problem}；${words(w.detail)}${count({ expectedCount: w.expectedCount ?? null, actualCount: w.actualCount ?? null })}` })),
      ...counterexamples.filter(c => !proven(c)).map(c => ({ title: words(c.title), location: words(c.location),
        note: [`缺少 ${PROOF.filter(key => !isText(c[key])).join('、')}，按未证实降级`, ...PROOF.map(key => words(c[key]))].filter(Boolean).join('；') }))],
  };
}

// 一次核验落成的结论。previous 是上一次的（没有是首次核验）：上次没解的只在明确判 resolved 时才算解决；机主放行过的（waived）原样留着，不算偏离。
// 列出来的每一条都算新条目，接着原来的编号往下排，绝不因为编号相同就丢掉（撞号由 readBlock 拦下）；只留档的跨次累计。truth 见 sift，只核对这次新列的。
export function settle(value, previous = null, truth = null) {
  const found = sift(value, truth), waived = previous?.waived ?? [], judged = new Map((value.resolutions ?? []).map(r => [r?.id, r]));
  const merge = (key, prefix) => {
    let last = previous?.numbered?.[prefix] ?? 0;
    const open = (previous?.[key] ?? []).filter(({ id }) => judged.get(id)?.status !== 'resolved')
      .map(item => ({ ...item, ...judged.get(item.id)?.evidence && { evidence: words(judged.get(item.id).evidence) } }));
    const fresh = found[key].map(item => ({ ...item, id: `${prefix}${++last}` }));
    return [[...open, ...fresh], last];
  };
  const [wordDeviations, W] = merge('wordDeviations', 'W'), [counterexamples, C] = merge('counterexamples', 'C');
  const recordOnly = [...previous?.recordOnly ?? [], ...found.recordOnly].filter((r, i, all) => all.findIndex(o => o.title === r.title && o.location === r.location) === i);
  return { mainPath: found.mainPath, wordDeviations, counterexamples, recordOnly, waived, numbered: { W, C } };
}

// 干净：核验的就是现在的提交，且没有未解的原话偏离与反例。不改反例（拒修）的反例仍列着，所以也不干净。
export const isClean = ({ verify, head }) => Boolean(verify) && verify.head === head && !verify.wordDeviations.length && !verify.counterexamples.length;

// —— 写成文字 ——
const line = text => escapeDetails(text).replace(/\s*\n\s*/g, ' ');
const count = ({ expectedCount, actualCount }) => expectedCount === null && actualCount === null ? '' : `（应有 ${expectedCount ?? '未知'}，实际 ${actualCount ?? '未知'}）`;
export const deviationsText = list => list.map(w => [`- **${w.id}** 「${line(w.quote)}」${count(w)}：${line(w.detail)}`, w.evidence && `  - 复核：${line(w.evidence)}`].filter(Boolean).join('\n')).join('\n');
export const counterexamplesText = list => list.map(c => [`- **${c.id}** ${line(c.title)}${c.location ? `（\`${c.location}\`）` : ''}`, `  - 触发：${line(c.trigger)}`,
  `  - 后果：${line(c.consequence)}`, `  - 基线对照：${line(c.baseline)}`, c.evidence && `  - 复核：${line(c.evidence)}`].filter(Boolean).join('\n')).join('\n');
// 未解的条目：主 Agent 的处理卡、PR 与批准卡共用。只留档的绝不进这里。
export const openText = ({ wordDeviations, counterexamples }) => [wordDeviations.length && `### 原话偏离\n${deviationsText(wordDeviations)}`,
  counterexamples.length && `### 反例\n${counterexamplesText(counterexamples)}`].filter(Boolean).join('\n\n');
export const evidenceText = ({ mainPath, head, who }, images = false) => [`### 核验取证`,
  `- **真实入口**：${mainPath.status === 'verified' ? '已实测' : '没验到'}。${line(mainPath.summary)}`, `- **核验者**：${who}，提交 \`${head}\``,
  ...mainPath.screenshots.length ? images ? ['', ...mainPath.screenshots.map((path, i) => `![运行态截图 ${i + 1}](${path})`)] : [`- **运行态截图**：${mainPath.screenshots.length} 张，在本次运行的产物里`] : []].join('\n');
export const recordText = list => list.length ? detailsBlock(`仅留档观察（不触发返工），${list.length} 条`,
  list.map(r => `- ${line(r.title)}${r.location ? `（\`${r.location}\`）` : ''}${r.note ? `：${line(r.note)}` : ''}`).join('\n')) : '';

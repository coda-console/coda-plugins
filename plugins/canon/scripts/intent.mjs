// 意图：机主确认过的那张卡上的文字，三段是为什么、做成什么样、不做不动。它长什么样、怎么改、多仓怎么合、怎么写成文字，只在这里。
// 条目是「做成什么样」里的一条 { id, text, was? }，was 是机主最初确认的说法，改过才有。结论是核验者对一条的回答 { id, text, result, ran, saw, at, screenshots }，text 是回答时那一条的说法。
// 说法变了，以前的结论就过时：不另设标记，比 text 就知道。纯函数，不碰 git、gh、coda。
import { detailsBlock, escapeDetails } from './details.mjs';

const isText = value => typeof value === 'string' && value.trim() !== '';
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
export const line = text => escapeDetails(text).replace(/\s*\n\s*/g, ' ');
const LABELS = { done: '做到', missing: '没做到', unverified: '没验到', elsewhere: '不在这次范围' };
const FINE = ['done', 'elsewhere'];

// —— 读 ——
const WANTED = '做成什么样', NAMES = /^(为什么|做成什么样|不做[、，,和与 ]*不动)\s*(?:[:：]\s*(.*))?$/;
// 顶格的一行是不是段标题。三段的名字认 # 标题、整行加粗与单独一行，冒号后面可以接着写正文；别的标题只看 # 与整行加粗。
// level 用来认「同级或更高」：# 是 1 到 6，加粗 7；单独一行的名字之后，只有 # 标题和另两段的名字算下一段。
function titleOf(row) {
  const [, marks, headed] = /^(#{1,6})\s+(.*)$/.exec(row) ?? [], [, bold, after] = /^\*\*(.+?)\*\*\s*(.*)$/.exec(headed ?? row) ?? [];
  const [, name, rest = ''] = NAMES.exec(`${bold ?? headed ?? row}${after ?? ''}`.trim()) ?? [], level = marks?.length ?? (bold && /^[:：]?$/.test(after) ? 7 : 6.5);
  return name || level !== 6.5 ? { name, rest, level } : null;
}
// 「做成什么样」一段的各行；code 是在围栏代码块里，那里的 # 与数字不是标题和编号。
function sectionOf(text) {
  const rows = [];
  let level = null, code = false;
  for (const row of text.split(/\r?\n/)) {
    const fence = /^\s*(```|~~~)/.test(row), title = code || fence ? null : titleOf(row);
    if (title?.name === WANTED) { level ??= title.level; if (title.rest) rows.push({ row: title.rest }); }
    else if (level !== null) { if (title && (title.name || title.level <= level)) break; rows.push({ row, code: code || fence }); }
    if (fence) code = !code;
  }
  return rows;
}
// 编号后面紧跟数字的是小数，不是新的一条；比第一条缩得更深的是它下面的小点。
const NUMBER = /^(\s*)\d{1,3}(?:[.、)）](?!\d))\s*/, BULLET = /^()-\s+/;
// 意图里的条目，编号按先后重排成 1 到 n。永远至少有一条：没有这一段、里面没有条目，整段文字算一条；文字是空的用 fallback（需求名或 PR 标题）。
export function readItems(text, fallback = '') {
  const whole = String(text ?? '').trim(), rows = sectionOf(whole);
  const mark = [NUMBER, BULLET].find(pattern => rows.some(({ row, code }) => !code && pattern.test(row)));
  const found = [];
  let depth = null;
  for (const { row, code } of mark ? rows : []) {
    const start = code ? null : mark.exec(row);
    if (start && start[1].length <= (depth ??= start[1].length)) found.push([row.slice(start[0].length)]);
    else found.at(-1)?.push(row);
  }
  const texts = found.map(([first, ...more]) => {
    const pad = Math.min(...more.filter(row => row.trim()).map(row => /^\s*/.exec(row)[0].length));
    return [first, ...more.map(row => row.slice(pad).trimEnd())].join('\n').trim();
  }).filter(Boolean);
  return (texts.length ? texts : [whole || String(fallback ?? '').trim()]).map((text, i) => ({ id: i + 1, text }));
}

// —— 改 ——
const CHANGE = /^\s*(?:-\s+)?第\s*(\d+)\s*条\s*改成\s*[:：]\s*(.*)$/;
// 备注里一行一条「第 N 条改成：…」，其余文字是理由。读不出或不成立时 problem 写明原因，卡退回去重写。
export function readChanges(note, items) {
  const changes = [], reason = [], problems = [];
  for (const row of String(note ?? '').split(/\r?\n/)) {
    const [, number, said] = CHANGE.exec(row) ?? [];
    if (!number) { reason.push(row); continue; }
    const id = Number(number), text = said.trim(), item = items.find(item => item.id === id);
    if (!item) problems.push(`没有第 ${id} 条，一共 ${items.length} 条`);
    else if (!text) problems.push(`第 ${id} 条改成的内容是空的`);
    else if (text === item.text) problems.push(`第 ${id} 条改得和原来一样`);
    else if (changes.some(change => change.id === id)) problems.push(`第 ${id} 条写了两次`);
    else changes.push({ id, from: item.text, text });
  }
  if (!changes.length && !problems.length) problems.push('备注里没有「第 N 条改成：…」，要改的每一条各写一行');
  return { changes, reason: reason.join('\n').trim(), problem: problems.join('；') };
}
// 机主同意后换成新说法，记下最初的；改回最初的就不算改过。
export const reword = (items, changes) => items.map(item => {
  const change = changes.find(({ id }) => id === item.id), was = item.was ?? item.text;
  return change ? { id: item.id, text: change.text, ...was !== change.text && { was } } : item;
});
// 成员自己改过的条目 [{ id, from, text }]，接上这一次的：同一条改两次只记首尾，改回去就不记。
export const addChanges = (kept, changes) => [...kept.filter(({ id }) => !changes.some(change => change.id === id)),
  ...changes.map(change => ({ ...change, from: kept.find(({ id }) => id === change.id)?.from ?? change.from }))].filter(({ from, text }) => from !== text);
// 成员按所属交付此刻的条目重来：自己改过的接着算；交付里那一条后来也改了，以交付的为准。
export function rebase(items, changes) {
  const kept = changes.filter(({ id, from }) => items.some(item => item.id === id && item.text === from));
  return { items: reword(items, kept), reworded: kept };
}
// 登记时把各成员改过的带进交付的条目。members 是 [{ name, reworded }]；与别的成员、或与交付现在的说法对不上就交回，由机主定一个。
export function adoptChanges(items, members) {
  const taken = new Map();
  for (const { name, reworded } of members) for (const { id, from, text } of reworded) {
    const now = items.find(item => item.id === id), other = taken.get(id);
    if (now?.text === text) continue;
    if (now?.text !== from) return { problem: `${name} 把第 ${id} 条改成了「${line(text)}」，交付里它现在是「${line(now?.text ?? '')}」。重新发起 ${name} 的 develop，按现在的说法核验；要用 ${name} 的说法，就选「请机主改意图」` };
    if (other && other.text !== text) return { problem: `第 ${id} 条在两个成员里改得不一样：${other.name} 是「${line(other.text)}」，${name} 是「${line(text)}」。选「请机主改意图」定成一个，再重新发起说法对不上的成员` };
    taken.set(id, { id, name, text });
  }
  return { items: reword(items, [...taken.values()]), problem: '' };
}

// —— 结论 ——
// 对一条现在的说法作出的结论；说法变过的、没回答过的都是 undefined，必须重新回答。
const answerTo = (results, item) => results?.find(({ id, text }) => id === item.id && text === item.text);
export const staleItems = ({ items }, results) => items.filter(item => !answerTo(results, item));
export const missingItems = ({ items }, results) => items.filter(item => answerTo(results, item)?.result === 'missing');
export const allFine = ({ items }, results) => items.every(item => FINE.includes(answerTo(results, item)?.result));
// 一个回答不合格的地方，没有是空数组。partial 是这次只做其中一部分：条目可以不在范围。
export const answerProblems = ({ result, ran, saw, screenshots }, partial) => [
  !Object.hasOwn(LABELS, result ?? '') && 'result 须是 done、missing、unverified、elsewhere 之一',
  result === 'elsewhere' && !partial && 'result 不能是 elsewhere：这份意图全由这次改动做完',
  result !== 'elsewhere' && !isText(ran) && 'ran 须写核验依据或方法',
  !isText(saw) && (result === 'elsewhere' ? 'saw 须写它归哪个仓或哪一棒' : 'saw 须写看到什么'),
  !(screenshots === undefined || Array.isArray(screenshots) && screenshots.every(path => typeof path === 'string')) && 'screenshots 须是路径数组',
].filter(Boolean);
// 成员凭据里的条目、结论与改过的条目是不是写全了：有一项读不懂就给出它的名字。
export function credentialProblems({ items, results, reworded }) {
  if (!(Array.isArray(items) && items.length && items.every((item, i) => isObject(item) && item.id === i + 1 && isText(item.text) && (item.was === undefined || isText(item.was))))) return ['items'];
  const ids = items.map(({ id }) => id), listed = Array.isArray(results) && results.every(isObject) ? results.map(({ id }) => id) : [];
  return [
    !(listed.length === ids.length && ids.every(id => listed.includes(id)) && results.every(answer => isText(answer.text) && /^[0-9a-f]{40}$/.test(answer.at ?? '') && !answerProblems(answer, true).length)) && 'results',
    !(Array.isArray(reworded) && reworded.every(change => isObject(change) && isText(change.from) && items.some(({ id, text }) => id === change.id && text === change.text))) && 'reworded',
  ].filter(Boolean);
}

// —— 合 ——
// 每一条在各成员那里的结论合成一个，取最差的。members 是 [{ name, results }]，单仓只有一个、name 是空的。said 是各成员的回答，不在范围的不参与比较。
// 过时的回答不论原来是什么都算没验到（stale）；只有过时的「不在这次范围」，在有成员对现在的说法给过别的结论时不列：机主改一条，无关的仓不必跟着重验。
// chained 是还有后面的棒次（或别的仓）：没人做的条目不算漏。
export function combine({ items }, members, chained) {
  return items.map(item => {
    const worked = members.some(({ results }) => !['elsewhere', undefined].includes(answerTo(results, item)?.result));
    const said = members.flatMap(({ name, results }) => {
      const old = results.find(({ id }) => id === item.id), fresh = answerTo(results, item);
      if (!fresh && worked && old?.result === 'elsewhere') return [];
      return [{ name, ...fresh ?? { stale: true, result: 'unverified', ran: '', saw: old ? '核验的是改之前的说法' : '没有核验这一条', at: old?.at ?? '', screenshots: [] } }];
    });
    const counted = said.filter(({ result }) => result !== 'elsewhere'), result = ['missing', 'unverified', 'done'].find(worst => counted.some(({ result }) => result === worst)) ?? (chained ? 'elsewhere' : 'missing');
    return { ...item, result, said, nobody: !counted.length };
  });
}
export const isFine = ({ result }) => FINE.includes(result);

// —— 写成文字 ——
const bare = text => line(text).replace(/[。；]+$/, '');
const under = (text, pad) => escapeDetails(text).replace(/\n/g, `\n${pad}`);
const ordinal = ids => `第 ${ids.join('、')} 条`;
// 「第 2、4 条没验到，第 6 条没做到」
export const groupedText = rows => [...new Set(rows.map(({ result }) => result))].map(result => `${ordinal(rows.filter(row => row.result === result).map(({ id }) => id))}${LABELS[result]}`).join('，');
function headline(rows) {
  const rest = rows.filter(({ result }) => result !== 'done');
  return rest.length ? `${rows.length} 条里 ${rows.length - rest.length} 条做到，${groupedText(rest)}。` : `${rows.length} 条都做到了。`;
}
const named = (name, text) => name ? `${name}：${text}` : text;
// 批准卡（单仓、多仓）与 PR 正文共用的清单：第一行是几条做到，然后逐条带结论，不是「做到」的把原因直接写在下面，截图不折叠，怎么验的折叠在最后。
// PR 正文只列这个仓对现在的说法给过结论、又归它做的条目，也不写原来的说法：有的仓是公开的，改过的条目可能归了别的仓，旧说法也可能是别的仓的内容。截图文件只在本机，卡上才显示。
export function checklistText({ confirmed }, all, { pr = false } = {}) {
  const rows = pr ? all.filter(({ said }) => said.some(({ stale, result }) => !stale && result !== 'elsewhere')) : all, inOrder = rows.every(({ id }, i) => id === i + 1);
  const why = ({ result, said, nobody }) => nobody && result === 'missing' ? ['登记的仓里没有一个做这条']
    : said.filter(one => result === 'elsewhere' || !FINE.includes(one.result)).map(one => named(one.name, `${one.result === result ? '' : `${LABELS[one.result]}。`}${line(one.saw)}`));
  // 中间缺了几条时不用有序列表：渲染时会重新从头编号，编号就对不上了。
  const list = rows.map(row => [`${inOrder ? `${row.id}. ` : `- 第 ${row.id} 条 `}**${LABELS[row.result]}**${row.was && !pr ? `（你改过，原来是「${line(row.was)}」）` : ''}：${under(row.text, inOrder ? '   ' : '  ')}`,
    ...row.result === 'done' ? [] : why(row).map(text => `${inOrder ? '   ' : '  '}- ${text}`)].join('\n'));
  const shots = rows.flatMap(({ id, said }) => said.flatMap(({ name, screenshots = [] }) => screenshots.map((path, i) => ({ id, path, text: `${name ? `${name} ` : ''}第 ${id} 条 运行态截图 ${i + 1}` }))));
  // 有仓做了这一条，就不列说它「不在这次范围」的仓。
  const proof = rows.map(({ id, said, nobody }) => [`- **第 ${id} 条**`, ...said.filter(one => nobody || one.result !== 'elsewhere').map(({ name, result, ran, saw, at }) =>
    `  - ${named(name, `${LABELS[result]}。${isText(ran) ? `依据：${bare(ran)}；看到：` : ''}${bare(saw)}${at ? `（提交 \`${at.slice(0, 12)}\`）` : ''}`)}`)].join('\n')).join('\n');
  return [!confirmed && '这份意图是 Agent 写的，你还没确认过。批准合并就算你同意它。',
    ...rows.length ? [headline(rows), `### 做成什么样\n${list.join('\n')}`,
      pr ? shots.length && `运行态截图 ${shots.length} 张（${ordinal([...new Set(shots.map(({ id }) => id))])}），在本次运行的产物里。` : shots.map(({ path, text }) => `![${text}](${path})`).join('\n'),
      detailsBlock('怎么验的', proof)] : ['现在没有要在这里列出的条目。']].filter(Boolean).join('\n\n');
}
// 没做到的条目：处理卡用。
export const missingText = (intent, results) => missingItems(intent, results).map(item => { const { ran, saw } = answerTo(results, item); return `- **第 ${item.id} 条** ${under(item.text, '  ')}\n  - 依据：${line(ran)}\n  - 看到：${line(saw)}`; }).join('\n');
// 条目现在的说法，逐条列出；给核验者与 Agent 看。
export const itemsText = items => items.map(({ id, text }) => `${id}. ${under(text, '   ')}`).join('\n');
// 上次的结论，一条一行：窄复核时告诉核验者哪些可以沿用。
export const resultsText = (items, results) => items.map(item => { const { result, saw } = answerTo(results, item); return `- 第 ${item.id} 条「${line(item.text)}」：${LABELS[result]}。${line(saw)}`; }).join('\n');
// 意图全文：机主确认的原文，后来改过的条目另列在后面。
export function intentText({ text, items }) {
  const changed = items.filter(({ was }) => was);
  return [text.trim() || items[0].text, changed.length && `机主后来改过的条目，以这里为准：\n${changed.map(({ id, text, was }) => `- 第 ${id} 条：${line(text)}（原来是「${line(was)}」）`).join('\n')}`].filter(Boolean).join('\n\n');
}
// 请机主改意图的卡：每条写明原来是什么、想改成什么。shared 是意图由几棒共用：后面几棒读的仍是最初确认的那份，要让机主在知情时同意。
export const changesText = ({ changes, reason }, { shared }) => [...changes.map(({ id, from, text }) => `**第 ${id} 条**\n- 原来：${under(from, '  ')}\n- 改成：${line(text)}`), `理由：${escapeDetails(reason || '没有写')}`,
  ...shared ? ['这份意图分几棒做，同意只改这一棒，后面几棒仍按原来的。要整单都改，选「按原来的做」，让 Agent 重新出一张整单的意图卡。'] : []].join('\n\n');

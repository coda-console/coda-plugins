#!/usr/bin/env node
// 冻住插件页面上会改东西、却没走协议操作的动作：名单在 scripts/page-writes.txt，只许减少。
//   node scripts/page-writes.mjs [base]   给了 base 的，再和 <base> 分叉点上的名单比：条目不能变多，冻结的不能挪去「不算」
// 动作由 scripts/lib/page-writes.mjs 从源码里读，新动作默认算写。防不住的三样，要靠评审：
//   - 已有的动作里多一个字段、多一个按钮：读得到的是动作名，读不到表单上有几件事（如 model-router 的 POST source-admin/sources）；
//   - 写进「不算」而理由是假的：检查只把新增的单独列出来；
//   - 动作的处理函数另在别处分派，如请求体经别的函数解析后再看字段，或页面库里新包了一层客户端的写入口。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPlugins } from './lib/page-writes.mjs';

export const LIST = 'scripts/page-writes.txt';
const SECTIONS = { 冻结: 'frozen', 不算: 'exempt', 认不出: 'unclear' };
const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
const show = key => key.replace(' | ', '：');

/** 名单的文字 → { frozen、exempt: [{ plugin, names, reason }], unclear: [{ plugin, file, code }], problems }。 */
export function parseList(text) {
  const list = { frozen: [], exempt: [], unclear: [], problems: [] }, seen = new Set();
  let section = null;
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim(), at = `${LIST}:${i + 1}`;
    if (!line || line.startsWith('#')) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) { section = SECTIONS[head[1]]; if (!section) list.problems.push(`${at}：不认识的一节「${head[1]}」`); continue; }
    const cells = line.split(' | ').map(cell => cell.trim()), wanted = section === 'unclear' ? 4 : 3;
    if (!section) { list.problems.push(`${at}：要写在 [冻结]、[不算] 或 [认不出] 下面`); continue; }
    if (cells.length !== wanted || cells.some(cell => !cell)) { list.problems.push(`${at}：${section === 'exempt' ? '缺理由，写成「插件 | 动作名 | 理由」' : section === 'frozen' ? '写成「插件 | 动作名 | 做什么」' : '写成「插件 | 文件 | 原文 | 理由」'}`); continue; }
    if (section !== 'unclear' && seen.has(line)) { list.problems.push(`${at}：和前面一行重复`); continue; }
    seen.add(line);
    const [plugin, second, third] = cells;
    list[section].push(section === 'unclear' ? { plugin, file: second, code: third } : { plugin, names: second.split(' + '), reason: third });
  }
  return list;
}
// 每条 → 它的动作；同一个动作有几条就数几。
const tally = entries => { const found = new Map(); for (const { plugin, names } of entries) for (const name of names) count(found, `${plugin} | ${name}`); return found; };
const tallyUnclear = entries => { const found = new Map(); for (const { plugin, file, code } of entries) count(found, `${plugin} | ${file} | ${code}`); return found; };

/** 名单和源码、和目标分支上的名单对一遍。`scanned` 是 scanPlugins 的结果，`before` 是目标分支上的名单文字，没有是 null。 */
export function check(scanned, text, before = null) {
  const list = parseList(text), problems = [...list.problems];
  const frozen = tally(list.frozen), exempt = tally(list.exempt), unclear = tallyUnclear(list.unclear), found = new Set(), spots = new Map();
  for (const [plugin, { actions, problems: unknown }] of scanned) {
    for (const [name, file] of actions) {
      const key = `${plugin} | ${name}`, free = exempt.has(key) || name.startsWith('coda.') && exempt.has(`* | ${name}`);
      found.add(key);
      if (frozen.has(key) && free) problems.push(`${show(key)} 同时写在 [冻结] 和 [不算] 里`);
      else if (!frozen.has(key) && !free) problems.push(`plugins/${plugin}/${file}：页面多了一个不走协议操作的动作「${name}」。会改东西的登记成协议操作，页面用 coda.call 调；确实不改东西的，写进 ${LIST} 的 [不算] 并说明理由`);
    }
    for (const { file, line, code, text: why } of unknown) {
      const key = `${plugin} | ${file} | ${code}`;
      count(spots, key);
      if (spots.get(key) > (unclear.get(key) ?? 0)) problems.push(`plugins/${plugin}/${file}:${line}：${why}：${code}。换成认得出的写法，或让 scripts/lib/page-writes.mjs 认得它`);
    }
  }
  for (const key of frozen.keys()) if (!found.has(key)) problems.push(`${show(key)}：源码里已经没有了，从 ${LIST} 的 [冻结] 里删掉`);
  for (const key of exempt.keys()) if (!key.startsWith('* | ') && !found.has(key)) problems.push(`${show(key)}：源码里已经没有了，从 ${LIST} 的 [不算] 里删掉`);
  for (const [key, n] of unclear) if (n > (spots.get(key) ?? 0)) problems.push(`${show(key)}：源码里已经没有这处了，从 ${LIST} 的 [认不出] 里删掉`);
  for (const { plugin, names, reason } of list.exempt) if (reason.startsWith('页面没用')) for (const name of names) {
    const said = scanned.get(plugin)?.said ?? new Set(), service = /^\S+ ([^/\s]+)/.exec(name)?.[1];
    if (service ? [...said].some(one => one.startsWith(`coda-view://service/${service}`)) : said.has(name)) problems.push(`${plugin}：${name} 的理由写着页面没用，可页面里出现了这个名字`);
  }

  let added = [];
  if (before !== null) {
    const old = parseList(before), was = tally(old.frozen), wasUnclear = tallyUnclear(old.unclear), wasExempt = tally(old.exempt);
    for (const [key, n] of frozen) if (n > (was.get(key) ?? 0)) problems.push(`${show(key)}：[冻结] 里有 ${n} 条，目标分支上是 ${was.get(key) ?? 0} 条；名单只许减少，新动作要登记成协议操作`);
    for (const key of was.keys()) {
      const name = key.slice(key.indexOf(' | ') + 3);
      if (exempt.has(key) || name.startsWith('coda.') && exempt.has(`* | ${name}`)) problems.push(`${show(key)}：目标分支上是冻结的，不能挪去 [不算]`);
    }
    for (const [key, n] of unclear) if (n > (wasUnclear.get(key) ?? 0)) problems.push(`${show(key)}：[认不出] 比目标分支多，这里也只许减少`);
    added = list.exempt.flatMap(({ plugin, names, reason }) => names.filter(name => !wasExempt.has(`${plugin} | ${name}`)).map(name => `${plugin}：${name}（${reason}）`));
  }
  const perPlugin = new Map();
  for (const { plugin } of list.frozen) count(perPlugin, plugin);
  return { problems, added, perPlugin, total: list.frozen.length, exempt: exempt.size, unclear: list.unclear.length };
}

/** 目标分支（分叉点）上的名单；那边还没有这份名单是 null。 */
export function listAt(base, cwd) {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}：${result.stderr.trim()}`);
    return result.stdout;
  };
  const fork = git('merge-base', base, 'HEAD').trim();
  return git('ls-tree', '--name-only', fork, '--', LIST).trim() ? git('show', `${fork}:${LIST}`) : null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const base = process.argv[2], cwd = process.cwd(), before = base ? listAt(base, cwd) : null;
  const { problems, added, perPlugin, total, exempt, unclear } = check(scanPlugins(cwd), readFileSync(join(cwd, LIST), 'utf8'), before);
  if (base && before === null) console.log(`${base} 上还没有 ${LIST}，这次只对照源码`);
  if (added.length) console.log(`这次新归进「不算」的动作，请看理由站不站得住：\n${added.map(one => `  ${one}`).join('\n')}`);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log(`插件页面不走协议操作的写动作 ${total} 条（${[...perPlugin].map(([id, n]) => `${id} ${n}`).join('、')}）；不算写的 ${exempt} 个，认不出的写法 ${unclear} 处`);
}

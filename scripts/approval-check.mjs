#!/usr/bin/env node
// 目标分支保护检查（.coda/workflows/approval-check.bpmn，挂点 approval）：这次改动要不要本人批准。
// 流程定义与本脚本取自目标分支当前提交，待验提交 head 只当数据读（git diff / git cat-file），不检出、不执行它的任何内容。
// 脚本只用 Node 自带模块：保护规则不依赖待验改动能顺手改掉的别处代码。
//   CHECK_BASE=<提交或引用，留空取 HEAD> CHECK_HEAD=<40 位小写 SHA> node scripts/approval-check.mjs
// 输出 approvalReason：没有命中是空串，命中是中文原因的 JSON 数组文本（单行）。查不了（取不到提交、算不出分叉点）就非零退出。
import { spawnSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;

// 路径规则一律不分大小写：macOS 默认文件系统上 Scripts/ 与 scripts/ 合入后是同一处。
const GATE = [
  /^\.coda\/(workflows\/|review\.md$)/i,
  /^\.github\/(workflows|actions)\//i,
  /^scripts\/(approval-check|wait-release|check-plugins|publish-npm|stage-)/i,
  // 上面这些脚本和块检查流程实际执行、引用的部分：版本与测试门禁、首发与废弃通道、发布前的归档核对与二进制锁定。
  /^scripts\/(check-versions|ci-tests|build-views|install-plugins|npm-|observe-vm-lock\.json$|lib\/)/i,
  // 这两道流程自己的回归单测与它们用的临时仓。
  /^test\/((approval-check|wait-release)\.test|helpers\/git-repo)\.mjs$/i,
];
const DOCS = [/(^|\/)(AGENTS|CLAUDE)(\.local)?\.md$/i, /^\.coda\/construction-rules\.md$/i];
const EXTERNAL_AUTH = [
  // 好友授权的发放、签名验证与同步；只做展示、价目的几个文件除外，新文件默认算在内。
  /^plugins\/friends\/(main\.mjs$|scripts\/|view\/(share|packet)-form\.mjs$|lib\/(?!(avatar|friends|prices|prices-builtin|price-core|runtime-metadata|borrowed-quota|view-members|machine-record)\.))/i,
  // 好友私信与群：身份准入、群籍资格、加好友、代发授权。
  /^plugins\/friend-chat\/lib\/(grants|identity|group-events|group-state|group-friend-add|group-seal|group-endpoint)\.mjs$/i,
  // 远程执行：清单里的入口、判定点、受限执行、远程更新。
  /^plugins\/remote-exec\/(main\.mjs$|lib\/(gate|sandbox|update|definitions)\.mjs$|scripts\/update-machine\.mjs$)/i,
  // 借给好友的 Agent 运行时与隔离边界。
  /^plugins\/[^/]+\/(lib\/)?(friend-runtime|isolated-runtime|isolated-session)\.mjs$/i,
  /^plugins\/[^/]+\/agent\/(lend|isolated|core-isolated)[\w-]*\.mjs$/i,
];
const MERGE_GATE = [
  /^plugins\/canon\/(\.coda\/|main\.mjs$|scripts\/(intent|policy|owner-decisions|canon|canon-verify|develop|deliver|deliver-lib|verify|verify-lib|github-checks)\.mjs$)/i,
  /^plugins\/composer\/(\.coda\/|scripts\/(develop|deliver|deliver-lib|owner-decisions|github-checks)\.mjs$)/i,
  /^plugins\/review\/(\.coda\/|scripts\/(approval|checks|merge|release|owner-decisions)\.mjs$)/i,
];
// memory 的定宽日志：全部读写与编解码都在这两个文件。
const STORAGE = [/^plugins\/memory\/lib\/(store|optmem)\.mjs$/i,
  // 路径上写明是迁移的文件（migrate*.mjs、migrations/ 下的任何文件）；测试与说明不算。
  /^(?!(test|docs)\/)(?!.*\.md$).*migrat(e|ion)/i];

// 以下按内容看，只看插件的后端代码（页面与说明文字不算）。
const SOURCE = /^plugins\/[^/]+\/(?!node_modules\/|view\/).*\.(mjs|cjs|js|ts)$/i;
const PERSISTENCE = /(^|[/-])(store|db|journal|state|queue|records?|json-file|recorder|audit)\.mjs$/i;
const changedLines = pattern => text => text.split('\n').filter(line => pattern.test(line)).map(line => line.trim());
const matches = pattern => text => [...text.matchAll(pattern)].map(match => match[0].replace(/\s+/g, ' ').trim());
// JS 源码去掉注释得 code；mask 与 code 等长，另把字符串、模板与正则的内容抹成空格，括号只在 mask 上配对。
const TOKEN = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:\\[\s\S]|[^'\\\n])*'?|"(?:\\[\s\S]|[^"\\\n])*"?)|([\p{L}\p{N}_$]+)|(\s+)|([\s\S])/uy;
const TEMPLATE = /(?:\\[\s\S]|\$(?!\{)|[^`\\$])*(?:`|\$\{)?/y;
const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/y;
// 前一个记号是这些时，「/」开的是正则而不是除号。条件括号后面是语句的开头：它的闭括号记成空串。
const CONDITION = /^(if|while|for|with)$/;
const BEFORE_REGEX = /^([(,=:[!&|?{};+\-*%<>~^}]|return|typeof|case|of|in|delete|void|throw|instanceof|new|yield|await|else|do)?$/;

export function scanSource(text) {
  let code = '', mask = '', last = '', before = '', depth = 0;
  const parens = []; // 每个还没闭合的圆括号是不是条件括号
  const open = []; // 每个还没收尾的模板插值 ${ 所在的大括号层数
  const blank = chunk => chunk.replace(/[^\n]/g, ' ');
  const emit = (chunk, masked = chunk) => { code += chunk; mask += masked; };
  const at = (pattern, index) => { pattern.lastIndex = index; return pattern.exec(text); };
  for (let i = 0; i < text.length;) {
    if (text[i] === '`' || text[i] === '}' && open.at(-1) === depth) {
      if (text[i] === '}') open.pop();
      const chunk = text[i] + at(TEMPLATE, i + 1)[0];
      emit(chunk, blank(chunk));
      i += chunk.length;
      if (chunk.length > 1 && chunk.endsWith('${')) { open.push(depth); last = '{'; } else last = ')';
      continue;
    }
    const regex = text[i] === '/' && text[i + 1] !== '/' && text[i + 1] !== '*' && BEFORE_REGEX.test(last) && at(REGEX, i);
    if (regex) { emit(regex[0], blank(regex[0])); i += regex[0].length; last = ')'; continue; }
    const [token, comment, string, word, space, other] = at(TOKEN, i);
    i += token.length;
    if (comment) emit(blank(token));
    else if (string) { emit(token, blank(token)); last = ')'; }
    else {
      emit(token);
      if (word) { [before, last] = [last, word]; }
      else if (!space) {
        // for await (…) 看再前一个词；.if(…) 与私有的 #if(…) 是方法，不是条件。
        if (other === '(') parens.push(CONDITION.test(last) ? before !== '.' && before !== '#' : last === 'await' && before === 'for');
        [before, last] = [last, other === ')' && parens.pop() ? '' : other];
        depth += other === '{' ? 1 : other === '}' ? -1 : 0;
      }
    }
  }
  return { code, mask };
}

// 从 from 起括号配平：是开括号时返回与它配对的闭括号位置；否则返回同一层里第一个 ; , 或外层闭括号的位置。
function endOf(mask, from) {
  const paired = '([{'.includes(mask[from]);
  for (let i = from, depth = 0; i < mask.length; i++) {
    if ('([{'.includes(mask[i])) depth++;
    else if (')]}'.includes(mask[i])) {
      if (depth === 0) return i;
      if (--depth === 0 && paired) return i;
    } else if (depth === 0 && (mask[i] === ';' || mask[i] === ',')) return i;
  }
  return mask.length;
}

// 名字里带 migrate / migration 的函数、方法、类、变量与属性的整个定义：只改函数体、签名不动也看得出来。
export function migrationBlocks({ code, mask }) {
  const skip = index => index + /^\s*/.exec(mask.slice(index))[0].length;
  const blocks = [];
  for (const found of mask.matchAll(/[\p{L}\p{N}_$]*migrat(?:e|ion)[\p{L}\p{N}_$]*/giu)) {
    let next = skip(found.index + found[0].length), end;
    if (mask[next] === '(') {
      let body = skip(endOf(mask, next) + 1);
      if (mask[body] === ':') body = mask.indexOf('{', body); // TypeScript 的返回类型
      if (mask[body] === '{') end = endOf(mask, body) + 1; // 没有函数体的是调用
    } else if (mask[next] === '=' && mask[next + 1] !== '=') end = endOf(mask, next + 1);
    else if (mask[next] === ':') {
      // 值只是一段文字的属性是名称、说明一类的文案，不是迁移的实现。
      const value = endOf(mask, next + 1);
      if (mask.slice(next + 1, value).trim()) end = value;
    }
    else if (/\bclass\s+$/.test(mask.slice(0, found.index))) {
      next = mask.indexOf('{', next);
      if (next >= 0) end = endOf(mask, next) + 1;
    }
    if (end !== undefined) blocks.push(code.slice(found.index, end).replace(/\s+/g, ' ').trim());
  }
  return blocks;
}

// 每条给出文件里「要紧的那部分」，分叉点与待验提交上不一样才算改了。吃的是 scanSource 的结果，注释不算改动。
const inCode = part => source => part(source.code);
const SCHEMA_PARTS = [
  inCode(matches(/\b(CREATE\s+((UNIQUE|VIRTUAL)\s+)?(TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX|TRIGGER|VIEW)|PRAGMA\s+user_version)\b[^;`]*/g)),
  // 迁移的定义整块比；迁移表追加一步 UPDATE 也在里面。
  migrationBlocks,
  inCode(changedLines(/\bmigrat(e|ion)\w*\s*\(/i)),
];
const FORMAT_PARTS = matches(/\bv\s*:\s*\d+\b|\bschema\w*\s*[:=]\s*['"`][\w./-]+@\d+|[\w.-]*[.-]v\d+\.(json|ndjson|jsonl|sqlite|log)\b|['"`/][\w.-]+-v\d+(\.discarded)?['"`/]/gi);
const AUDIENCE_PARTS = changedLines(/\bdelegatedFriend\b|\bcaller\??\.(friend|guest|visitor)\b|\baudiences?\s*:|resource-grant@1|friend-?shares/i);
const SIGNING_PARTS = changedLines(/mergePolicy|CODA_RUN_START/);

const unique = list => [...new Set(list)].sort();
const differs = (part, before, after) => JSON.stringify(unique(part(before))) !== JSON.stringify(unique(part(after)));

function gitIn(cwd) {
  const run = args => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const git = (...args) => {
    const result = run(args);
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${result.error?.message ?? result.stderr.trim()}`);
    return result.stdout;
  };
  const commitOf = ref => {
    const result = run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
    return result.status === 0 ? result.stdout.trim() : null;
  };
  return { git, commitOf };
}

// 某个提交上的文件：清单里没有是 undefined；清单里有却读不出是错误，不能当成空文件放过。
function treeAt(git, commit) {
  const files = new Set(git('ls-tree', '-r', '-z', '--name-only', commit).split('\0').filter(Boolean));
  return { files, read: path => files.has(path) ? git('cat-file', 'blob', `${commit}:${path}`) : undefined };
}

const parse = text => { try { const value = JSON.parse(text); return value && typeof value === 'object' ? value : null; } catch { return null; } };
const MANIFEST = /^plugins\/[^/]+\/package\.json$/i;
const major = version => Number(/\d+/.exec(typeof version === 'string' ? version : '')?.[0] ?? NaN);
const stable = value => Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;

// 清单里面向好友、访客的声明：按「顶层键 → 内容」收集，数组里带名字的项按名字认，挪顺序不算改。
export function exposure(manifest) {
  const found = new Map();
  const add = (path, value) => {
    const top = path[0] === 'contributes' ? path[1] : path[0];
    found.set(top, [...found.get(top) ?? [], `${path.join('.')} ${JSON.stringify(stable(value))}`].sort());
  };
  const walk = (value, path) => {
    if (!value || typeof value !== 'object') return;
    // 授给好友、访客的权限组整组比较：往组里加一个操作也是放开。
    if (value.audiences && typeof value.audiences === 'object' && Object.keys(value.audiences).some(key => /^(friend|guest|visitor)/i.test(key))) return add(path, value);
    for (const [key, child] of Object.entries(value)) {
      if (['spec', 'status', 'input', 'result', 'properties'].includes(key)) continue; // 记录与调用的 JSON Schema
      const next = [...path, Array.isArray(value) ? child?.name ?? key : key];
      if (/^(friend|guest|visitor)\w*$|^friends\/|^give$|^reservedAccordKinds$/i.test(key)) add(next, child);
      else walk(child, next);
    }
  };
  walk(manifest, []);
  return found;
}

const protocolDependency = manifest => ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
  .map(field => major(manifest?.[field]?.['@coda-console/protocol'])).filter(Number.isFinite);
// 清单声明的协议：名字 → 最高大版本。
function protocolsOf(manifest) {
  const found = new Map();
  for (const protocol of Array.isArray(manifest?.contributes?.protocols) ? manifest.contributes.protocols : []) {
    const [, name, version] = /^(.+)@(\d+)$/.exec(protocol?.name ?? '') ?? [];
    if (name) found.set(name, Math.max(found.get(name) ?? 0, Number(version)));
  }
  return found;
}

// 一条原因一行、200 字以内：列几项写几项，列不下的写总数。
export function reasonLine(label, items) {
  const clean = unique(items).map(item => item.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, '?'));
  const text = count => `${label}：${clean.slice(0, count).join('、')}${count < clean.length ? ` 等共 ${clean.length} 项` : ''}`;
  let count = Math.min(clean.length, 5);
  while (count > 1 && text(count).length > 200) count--;
  const line = text(count);
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

export function approvalCheck({ base = '', head, cwd = process.cwd() }) {
  if (!SHA.test(head ?? '')) throw new Error(`head 须是 40 位小写提交号：${JSON.stringify(head)}`);
  const { git, commitOf } = gitIn(cwd);
  if (!commitOf(head)) git('fetch', '--quiet', 'origin', head);
  if (commitOf(head) !== head) throw new Error(`取不到待验提交 ${head}`);
  if (SHA.test(base) && !commitOf(base)) git('fetch', '--quiet', 'origin', base);
  const baseCommit = commitOf(base || 'HEAD');
  if (!baseCommit) throw new Error(`解析不出 base：${JSON.stringify(base || 'HEAD')}`);
  const fork = git('merge-base', baseCommit, head).trim();
  // 不识别改名：挪走或改名一个受保护文件，原路径也要列出来。
  const changed = git('diff', '--name-only', '-z', '--no-renames', fork, head).split('\0').filter(Boolean);
  const before = treeAt(git, fork), after = treeAt(git, head);

  const hits = { gate: [], docs: [], auth: [], exposure: [], merge: [], userCard: [], storage: [], major: [], protocol: [], broken: [] };
  const any = (rules, path) => rules.some(rule => rule.test(path));
  // 挪过目录的插件按包名找回分叉点上的清单。
  const oldByName = name => [...before.files].filter(path => MANIFEST.test(path) && !after.files.has(path))
    .map(path => parse(before.read(path))).find(manifest => manifest?.name === name);
  const oldProtocols = new Map();
  if (changed.some(path => MANIFEST.test(path))) {
    for (const path of [...before.files].filter(path => MANIFEST.test(path))) {
      for (const [name, version] of protocolsOf(parse(before.read(path)))) oldProtocols.set(name, Math.max(oldProtocols.get(name) ?? 0, version));
    }
  }

  for (const path of changed) {
    if (any(GATE, path)) hits.gate.push(path);
    if (any(DOCS, path)) hits.docs.push(path);
    if (any(EXTERNAL_AUTH, path)) hits.auth.push(path);
    if (any(MERGE_GATE, path)) hits.merge.push(path);
    if (any(STORAGE, path) || /^plugins\/.*\.sql$/i.test(path)) hits.storage.push(path);
    const old = before.read(path), now = after.read(path);
    const was = old ?? '', is = now ?? '';
    if (/^plugins\/[^/]+\/\.coda\/.*\.bpmn$/i.test(path) && [was, is].some(text => text.includes('coda:assignee="user"'))) hits.userCard.push(path);
    if (SOURCE.test(path)) {
      if (differs(AUDIENCE_PARTS, was, is)) hits.auth.push(path);
      if (differs(SIGNING_PARTS, was, is)) hits.merge.push(path);
      const [scanned, rescanned] = [scanSource(was), scanSource(is)];
      if (SCHEMA_PARTS.some(part => differs(part, scanned, rescanned)) || PERSISTENCE.test(path) && old !== undefined && now !== undefined && differs(FORMAT_PARTS, was, is)) hits.storage.push(path);
      if (/^plugins\/memory\/lib\/definitions\.mjs$/i.test(path) && differs(changedLines(/\b(LOG_REC|TREE_REC|LOG_FILE|TREE_DIR|CONFIG_FILE|ENTRY_MAX|RAW_MAX)\b/), was, is)) hits.storage.push(path);
    }
    if (!MANIFEST.test(path) && path !== 'package.json') continue;
    const next = now === undefined ? undefined : parse(now);
    if (next === null) { hits.broken.push(path); continue; }
    const previous = old !== undefined ? parse(old) : next && oldByName(next.name);
    const deps = [protocolDependency(previous), protocolDependency(next)];
    if (deps[0].length && deps[1].length && Math.max(...deps[1]) > Math.max(...deps[0])) hits.protocol.push(`${path} 的 @coda-console/protocol ${Math.max(...deps[0])} → ${Math.max(...deps[1])}`);
    if (path === 'package.json') continue;
    const [exposedBefore, exposedAfter] = [exposure(previous), exposure(next)];
    for (const key of new Set([...exposedBefore.keys(), ...exposedAfter.keys()])) {
      if (JSON.stringify(exposedBefore.get(key)) !== JSON.stringify(exposedAfter.get(key))) hits.exposure.push(`${path.split('/')[1]} 的 ${key}`);
    }
    for (const [name, version] of protocolsOf(next)) {
      if (oldProtocols.has(name) && version > oldProtocols.get(name)) hits.protocol.push(`${name}@${oldProtocols.get(name)} → @${version}`);
    }
    if (next && next.private !== true && previous && major(next.version) > major(previous.version)) hits.major.push(`${next.name} ${previous.version} → ${next.version}`);
  }

  const labels = {
    gate: '门禁或发布通道有改动', docs: '项目约定文档有改动', auth: '对外人授权的代码有改动', exposure: '清单里面向好友或访客的声明有改动',
    merge: '合并自动签署与门禁裁决有改动', userCard: '须本人批准的卡片流程有改动', storage: '数据存储格式或迁移有改动',
    major: '插件主版本升级', protocol: '协议大版本升级', broken: '插件清单读不出来，说不清改了什么',
  };
  return { fork, reasons: Object.entries(labels).filter(([key]) => hits[key].length).map(([key, label]) => reasonLine(label, hits[key])) };
}

export const approvalReason = reasons => reasons.length ? JSON.stringify(reasons) : '';

export function main(env = process.env, cwd = process.cwd()) {
  const { fork, reasons } = approvalCheck({ base: env.CHECK_BASE || '', head: env.CHECK_HEAD, cwd });
  const value = approvalReason(reasons);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `approvalReason=${value}\n`);
  const text = reasons.length ? ['需要本人批准：', ...reasons.map(reason => `- ${reason}`)].join('\n') : '没有命中受保护的改动';
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
  console.log(`分叉点 ${fork}\n${text}`);
}

// 直接运行时才执行。启动路径可能是符号链接；被 import() 时 argv[1] 也可能不存在，都按不是直接运行。
function direct() {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}
if (direct()) main();

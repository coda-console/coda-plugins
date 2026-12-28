// memory 插件（1.0 具名记忆本，协议 memory/engine@2，Level 90）的架构规则：R1–R6，加上 R7（各模块的导出签名锁定）。唯一规则源。
//
//   node .dickda/lints/memory-architecture.mjs              有问题逐行打印，退出码 1（dickda lint 就是这么跑的）
//   node .dickda/lints/memory-architecture.mjs --self-test  规则自检：往插件的临时副本里逐条种入违规，每条都必须被对应的规则抓到
//                                                           （再加 --verbose 打印每条种子实际报出的问题）
//
// 导出 checkMemoryPlugin(root) → string[]：root 是仓库根，返回的每一项是一条问题，开头是规则号。
// test/plugins/memory/architecture.test.mjs 断言它返回 []，同一套规则因此也跑在 npm test 里。
// 只用 Node 内置模块，只读；除了 require 一次 plugins/memory/lib/definitions.mjs 取常量，不运行插件的代码。
// 规则本体对 Builder 锁定：实现撞上规则时改实现；确实要改规则或签名，退回 Lead 重派 Architect。
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const PLUGIN = 'plugins/memory', TESTS = 'test/plugins/memory';

// R1：import 只能是这些内置模块（必须带 node: 前缀），或解析后仍在插件目录内的相对路径。
const BUILTINS = new Set(['node:assert', 'node:assert/strict', 'node:buffer', 'node:crypto', 'node:events', 'node:fs', 'node:fs/promises',
  'node:os', 'node:path', 'node:path/posix', 'node:string_decoder', 'node:timers', 'node:timers/promises', 'node:url', 'node:util', 'node:vm']);
// R2：没有外部二进制、没有网络、没有数据库、没有后台线程。
const FORBIDDEN_MODULES = new Set(['child_process', 'http', 'https', 'http2', 'net', 'tls', 'dgram', 'sqlite', 'worker_threads']);
const FORBIDDEN_TEXT = [[/\bfetch\s*\(/, 'fetch('], [/WebSocket/, 'WebSocket']];
// R3：L1 §1.1 的删除清单（这些文件名也不许复用），与旧引擎的残留字样。
const DELETED = [`${PLUGIN}/scripts/setup.mjs`, `${PLUGIN}/scripts/sync-project.mjs`, `${PLUGIN}/lib/mnemon.mjs`, `${PLUGIN}/lib/card.mjs`,
  `${PLUGIN}/lib/repo-cards.mjs`, `${PLUGIN}/lib/sync.mjs`, `${PLUGIN}/.coda`, `${TESTS}/card.test.mjs`, `${TESTS}/mnemon.test.mjs`,
  `${TESTS}/repo-cards.test.mjs`, `${TESTS}/sync.test.mjs`, `${TESTS}/fake-mnemon.mjs`, `${TESTS}/lock-child.mjs`];
// 0.4/0.5 的兼容路径（按项目与 Git 来源定位、显式开放、仓内旧目录导入、归属文件）也算残留：1.0 只按名字。
const RESIDUE = /mnemon|embedding|sqlite|autoSync|syncSchedule|lazySync|pull_request|appendToId|supersedes|memory_engine_(?:search|get|remember|link|archive|where)(?![\w])|memory\.(?:enabled|shared|memoryDir|retired)\b|repository-identity|repo_conflict|importLegacy|legacyPending|repoBind|repoGet/gi;
// R4：L1 §1.1 的依赖方向。数字是层，只能 import 层数更小的模块（下层不认识上层，同层互不认识）。
const LAYER = { 'lib/definitions.mjs': 0, 'lib/optmem.mjs': 1, 'lib/settings.mjs': 1, 'lib/queue.mjs': 1, 'lib/declarations.mjs': 1, 'lib/store.mjs': 2,
  'lib/service.mjs': 3, 'main.mjs': 4, 'scripts/instructions.mjs': 4, 'scripts/claim.mjs': 4 };
// 两个脚本只用 node:fs 认出自己是被直接运行的（realpathSync），读写都经 lib。
const FS_ALLOWED = new Set(['lib/store.mjs', 'lib/queue.mjs', 'lib/declarations.mjs', 'scripts/instructions.mjs', 'scripts/claim.mjs']);
// 脚本只许 import 这些插件模块：开场脚本不加载引擎，认领脚本只经 service.mjs 的 claim 写。
const SCRIPT_IMPORTS = { 'scripts/instructions.mjs': ['lib/declarations.mjs'], 'scripts/claim.mjs': ['lib/service.mjs', 'lib/definitions.mjs'] };
// R5：清单里写死的部分（其余数字与 definitions.mjs 比）。
const PROTOCOL = 'memory/engine@2', STREAM = 'peer', LEVEL = 108, MIN_VERSION = [1, 0, 0], TOOL_BYTES_MAX = 12288;
const USES = { 'coda/thread@1': ['workspace'], 'coda/machine@1': ['read'], [PROTOCOL]: [STREAM] };
const FILES = ['main.mjs', 'lib', 'scripts', 'skills', 'README.md'];
const SETTINGS = ['memory.wakeLines', 'memory.disabledNames'];
const REQUIRED = { list: [], create: ['name'], wake: [], note: ['text'], nap: [], recall: ['pattern'], zoom: ['block'], forget: ['block'] };
const BLOCK_PATTERN = '^\\d+-\\d+$', NAME_PATTERN = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
// 公开的节点记录只许这些字段：机器名与就绪状态，不含任何记忆本的名字、项目、日志或摘要。
const RECORD_SPEC = ['machine', 'status'], RECORD_STATUS = ['ready'];
// R6：写路径收口。
const WRITERS = /\b(?:logAppend|logPrepare|treePut|treeDrop|copyStore)\b/, WRITER_FILES = new Set(['lib/store.mjs', 'lib/service.mjs']);
const LOCK = /\bwithBookLock\b/, LOCK_FILES = new Set(['lib/queue.mjs', 'lib/service.mjs']);
// R7：锁定的导出。三个引擎模块只许用 `export [async] function` 导出下面这些，参数表逐字相同（不计空白）。
const SIGNATURES = {
  'lib/optmem.mjs': ['function cover(T, budget)', 'function parseBlock(text)', 'function blockLabel(block)', 'function pendingBlocks(T, countAt, limit)',
    'function pendingCount(T, countAt)', 'function checkText(text, entryChars)', 'function encodeLog(id, date, text)', 'function decodeLog(buf, index)',
    'function encodeTree(text)', 'function decodeTree(buf)', 'function paginate(lines, { partChars, partLines })', 'function parseConfig(text, where)'],
  'lib/store.mjs': ['async function openStore(root, memoryDir, { wakeLines })', 'async function logCount(store)', 'async function logExists(store)',
    'async function logPrepare(store, lock)', 'async function logSlice(store, lo, hi)', 'async function* logScan(store, T)', 'async function treeCount(store, size)',
    'async function treeGet(store, block)', 'async function logAppend(store, lock, date, text)', 'async function treePut(store, lock, block, text)',
    'async function treeDrop(store, lock, block, T)', 'async function storeNames(root, rel)', 'async function checkStore(store)', 'async function copyStore(source, target, lock)'],
  'lib/service.mjs': ['async function count(ctx)', 'async function books(ctx, skip = [])', 'async function create(ctx)',
    'async function claim({ stateDir, project, name, apply = false })', 'async function wake(ctx, { part = 1, snapshot } = {})', 'async function note(ctx, { text } = {})',
    'async function nap(ctx, { block, summary } = {})', 'async function recall(ctx, { pattern, limit } = {})', 'async function zoom(ctx, { block } = {})',
    'async function forget(ctx, { block } = {})'],
  'lib/declarations.mjs': ['async function readDeclarations(root, members)'],
};
const DEFINITIONS = ['CONFIG_FILE', 'ENTRY_MAX', 'KNOBS', 'LIST_LIMIT_MAX', 'LOG_FILE', 'LOG_REC', 'NAME_MAX', 'OPERATIONS', 'PART_CHARS_MAX', 'PART_LINES_MAX',
  'PATTERN_MAX', 'RAW_MAX', 'READ_ONLY', 'RECALL_LIMIT_MAX', 'RESULT_BYTES_MAX', 'TREE_DIR', 'TREE_REC', 'WAKE_LINES_MAX', 'WAKE_LINES_MIN', 'fail', 'isName'];

// ---- 源码扫描 ----

// 把源码按位置对齐地分成两个视图：code 里注释换成空白；bare 里注释、字符串、模板文本、正则的内容都换成空白（引号留着）。
// 规则在 bare 上找语句（注释和字符串里的字样不算数），再按同样的位置回 code 里取字符串的内容。解析不了就抛错，绝不放行。
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
export function scanSource(source) {
  const n = source.length, code = source.split(''), bare = source.split('');
  const blank = (view, from, to) => { for (let k = from; k < to; k++) if (view[k] !== '\n') view[k] = ' '; };
  const lineOf = at => source.slice(0, at).split('\n').length;
  let i = 0, last = '', word = '';
  const string = quote => {
    const start = i++;
    for (; i < n && source[i] !== quote; i++) {
      if (source[i] === '\n') throw new Error(`第 ${lineOf(start)} 行的字符串没有结束`);
      if (source[i] === '\\') i++;
    }
    if (i >= n) throw new Error(`第 ${lineOf(start)} 行的字符串没有结束`);
    blank(bare, start + 1, i++);
  };
  const regex = () => {
    let end = i + 1, inClass = false;
    for (; end < n && (source[end] !== '/' || inClass); end++) {
      if (source[end] === '\n') return false;
      if (source[end] === '\\') end++;
      else if (source[end] === '[') inClass = true;
      else if (source[end] === ']') inClass = false;
    }
    if (end >= n) return false;
    blank(bare, i + 1, end);
    for (i = end + 1; i < n && /[a-z]/i.test(source[i]);) i++;
    return true;
  };
  const template = () => {
    const open = i;
    let start = ++i;
    for (;;) {
      if (i >= n) throw new Error(`第 ${lineOf(open)} 行的模板字符串没有结束`);
      if (source[i] === '\\') i += 2;
      else if (source[i] === '`') { blank(bare, start, i++); return; }
      else if (source[i] === '$' && source[i + 1] === '{') {
        blank(bare, start, i);
        i += 2; last = '{'; word = '';
        body(open);
        start = ++i;
      } else i++;
    }
  };
  // inTemplate：正在扫模板里 ${ … } 的内容，遇到配对的 } 就返回（i 停在它上面）。
  function body(inTemplate) {
    for (let depth = 0; i < n;) {
      const c = source[i], d = source[i + 1];
      if (c === '/' && d === '/') { let end = source.indexOf('\n', i); if (end < 0) end = n; blank(code, i, end); blank(bare, i, end); i = end; continue; }
      if (c === '/' && d === '*') {
        const end = source.indexOf('*/', i + 2);
        if (end < 0) throw new Error(`第 ${lineOf(i)} 行的块注释没有结束`);
        blank(code, i, end + 2); blank(bare, i, end + 2); i = end + 2; continue;
      }
      if (c === '"' || c === "'") { string(c); last = c; word = ''; continue; }
      if (c === '`') { template(); last = c; word = ''; continue; }
      if (c === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^}'.includes(last) || REGEX_AFTER_WORD.has(word)) && regex()) { last = '/'; word = ''; continue; }
      if (/\s/.test(c)) { i++; continue; }
      if (/[\w$]/.test(c)) { const start = i; while (i < n && /[\w$]/.test(source[i])) i++; word = source.slice(start, i); last = 'a'; continue; }
      if (inTemplate !== undefined && c === '}' && depth-- === 0) return;
      if (inTemplate !== undefined && c === '{') depth++;
      // a++ / b 里的 / 是除号：把 ++、-- 当作一个操作数的结尾。
      last = (c === '+' || c === '-') && last === c && source[i - 1] === c ? ')' : c;
      word = ''; i++;
    }
    if (inTemplate !== undefined) throw new Error(`第 ${lineOf(inTemplate)} 行的模板字符串没有结束`);
  }
  body();
  return { code: code.join(''), bare: bare.join(''), lineOf };
}

// 一个文件里的全部静态 import / 再导出的说明符，以及绕过静态 import 的写法。
function importsOf(source) {
  const { code, bare, lineOf } = scanSource(source), specifiers = [], bypasses = [];
  for (const pattern of [/(?<![\w$.])import\s*(?:[\w$*{},\s]+?\bfrom\s*)?(['"]) *\1/g, /(?<![\w$.])export\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(['"]) *\1/g]) {
    for (const match of bare.matchAll(pattern)) {
      const end = match.index + match[0].length - 1, start = bare.lastIndexOf(match[1], end - 1) + 1;
      specifiers.push({ specifier: code.slice(start, end), line: lineOf(match.index) });
    }
  }
  for (const [pattern, what] of [[/(?<![\w$.])import\s*\(/g, '动态 import()'], [/(?<![\w$.])require\s*\(/g, 'require()'], [/\bcreateRequire\b/g, 'createRequire'], [/\bgetBuiltinModule\b/g, 'getBuiltinModule']]) {
    for (const match of bare.matchAll(pattern)) bypasses.push({ what, line: lineOf(match.index) });
  }
  return { code, bare, specifiers, bypasses };
}

// 导出声明：[{ name, signature }]，以及不是 `export [async] function` 形式的导出所在的行。
function exportsOf({ code, bare }, lineOf) {
  const functions = [], others = [];
  for (const match of bare.matchAll(/(?<![\w$.])export\b/g)) {
    const head = /^export\s+(async\s+)?function(\s*\*)?\s*([\w$]+)\s*\(/.exec(bare.slice(match.index));
    if (!head) { others.push(lineOf(match.index)); continue; }
    const open = match.index + head[0].length - 1;
    let close = open, depth = 0;
    for (; close < bare.length; close++) {
      if ('([{'.includes(bare[close])) depth++;
      else if (')]}'.includes(bare[close]) && --depth === 0) break;
    }
    functions.push({ name: head[3], signature: `${head[1] ? 'async ' : ''}function${head[2] ? '*' : ''} ${head[3]}${code.slice(open, close + 1)}`.replace(/\s+/g, '') });
  }
  return { functions, others };
}

// ---- 规则 ----

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(path, out); } else out.push(path);
  }
  return out;
};
const insidePlugin = rel => rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !posix.isAbsolute(rel);
const lineNumber = (text, at) => text.slice(0, at).split('\n').length;
// README.md 里标题含「升级」的那一节不查残留字样：升级说明要提到旧引擎。
function withoutUpgradeNotes(markdown) {
  let skip = 0;
  return markdown.split('\n').map(line => {
    const level = /^(#{1,6})\s/.exec(line)?.[1].length;
    if (level) skip = /升级/.test(line) ? level : (skip && level <= skip ? 0 : skip);
    return skip ? '' : line;
  }).join('\n');
}

export function checkMemoryPlugin(root) {
  const problems = [], add = (rule, message) => problems.push(`${rule}：${message}`);
  const pluginDir = join(root, PLUGIN);
  if (!existsSync(join(pluginDir, 'package.json'))) return [`R5 清单契约：找不到 ${PLUGIN}/package.json`];
  const files = walk(pluginDir).map(path => relative(pluginDir, path).split(sep).join('/'));
  const read = rel => readFileSync(join(pluginDir, rel), 'utf8');
  const modules = files.filter(rel => rel.endsWith('.mjs') || rel.endsWith('.js') || rel.endsWith('.cjs'));

  // R1 零依赖（清单一侧）
  let manifest;
  try { manifest = JSON.parse(read('package.json')); } catch (error) { return [`R5 清单契约：${PLUGIN}/package.json 不是合法 JSON：${error.message}`]; }
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) if (manifest[key] !== undefined) add('R1 零依赖', `清单不得有 ${key}`);
  for (const name of ['package-lock.json', 'node_modules']) if (existsSync(join(pluginDir, name))) add('R1 零依赖', `不得有 ${PLUGIN}/${name}`);

  // R3 残留清除
  for (const path of DELETED) if (existsSync(join(root, path))) add('R3 残留清除', `${path} 在删除清单里，不得存在（这个名字也不要复用）`);
  for (const rel of files) {
    const scope = modules.includes(rel) || rel === 'package.json' || posix.basename(rel) === 'SKILL.md' ? read(rel) : rel === 'README.md' ? withoutUpgradeNotes(read(rel)) : null;
    if (scope === null) continue;
    for (const match of scope.matchAll(RESIDUE)) add('R3 残留清除', `${PLUGIN}/${rel}:${lineNumber(scope, match.index)} 出现旧引擎的字样「${match[0]}」${rel === 'README.md' ? '（只有标题含「升级」的一节可以提）' : ''}`);
  }

  // R1（代码一侧）、R2、R4、R6、R7：逐个模块
  for (const rel of modules) {
    const where = `${PLUGIN}/${rel}`, source = read(rel);
    if (!rel.endsWith('.mjs')) { add('R1 零依赖', `${where}：插件只用 .mjs（ESM）`); continue; }
    for (const [pattern, text] of FORBIDDEN_TEXT) {
      const match = pattern.exec(source);
      if (match) add('R2 禁用能力', `${where}:${lineNumber(source, match.index)} 不得出现 ${text}（注释里也不行）`);
    }
    const writer = WRITERS.exec(source), locker = LOCK.exec(source);
    if (writer && !WRITER_FILES.has(rel)) add('R6 写路径收口', `${where}:${lineNumber(source, writer.index)} 出现 ${writer[0]}：五个写函数（logAppend、logPrepare、treePut、treeDrop、copyStore）的名字只许出现在 lib/store.mjs（定义）与 lib/service.mjs（调用），注释里也不行`);
    if (locker && !LOCK_FILES.has(rel)) add('R6 写路径收口', `${where}:${lineNumber(source, locker.index)} 出现 withBookLock：它只许在 lib/queue.mjs 定义、在 lib/service.mjs 调用，注释里也不行`);

    let scanned;
    try { scanned = importsOf(source); } catch (error) { add('R1 零依赖', `${where} 解析不了（${error.message}），无法核对它的 import`); continue; }
    for (const { what, line } of scanned.bypasses) add('R1 零依赖', `${where}:${line} 不得用 ${what}：只许静态 import`);
    const layer = LAYER[rel];
    for (const { specifier, line } of scanned.specifiers) {
      const at = `${where}:${line}`;
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        const bare = specifier.replace(/^node:/, '');
        if (FORBIDDEN_MODULES.has(bare)) add('R2 禁用能力', `${at} 不得 import ${specifier}（没有外部二进制、网络、数据库、后台线程）`);
        else if (!BUILTINS.has(specifier)) add('R1 零依赖', `${at} 不得 import ${specifier}：只许白名单里的内置模块（带 node: 前缀）或插件内的相对路径`);
        if (/^fs(\/|$)/.test(bare) && !FS_ALLOWED.has(rel)) add('R4 分层', `${at} 不得 import ${specifier}：文件系统只许 ${[...FS_ALLOWED].join('、')} 碰`);
        continue;
      }
      const target = relative(pluginDir, resolve(pluginDir, posix.dirname(rel), specifier)).split(sep).join('/');
      if (!insidePlugin(target)) { add('R1 零依赖', `${at} 的 ${specifier} 指到了 ${PLUGIN}/ 之外`); continue; }
      if (!existsSync(join(pluginDir, target)) || !statSync(join(pluginDir, target)).isFile()) { add('R1 零依赖', `${at} 的 ${specifier} 不存在`); continue; }
      if (rel.startsWith('lib/') && (target === 'main.mjs' || target.startsWith('scripts/'))) add('R4 分层', `${at}：lib/ 不得 import ${target}`);
      if (rel === 'lib/store.mjs' && (target === 'lib/service.mjs' || target === 'lib/queue.mjs')) add('R4 分层', `${at}：store.mjs 不得 import ${target}`);
      if (SCRIPT_IMPORTS[rel] && !SCRIPT_IMPORTS[rel].includes(target)) add('R4 分层', `${at}：${rel} 只许 import ${SCRIPT_IMPORTS[rel].join('、')}`);
      if (layer !== undefined && LAYER[target] !== undefined && LAYER[target] >= layer) add('R4 分层', `${at}：${rel} 不得 import ${target}（依赖只能指向更下层）`);
    }

    const locked = SIGNATURES[rel];
    if (locked) {
      const { functions, others } = exportsOf(scanned, at => lineNumber(source, at));
      for (const line of others) add('R7 签名锁定', `${where}:${line}：这个模块只许用 export [async] function 导出锁定的函数`);
      const found = new Map(functions.map(item => [item.name, item.signature]));
      for (const signature of locked) {
        const name = /function\*?\s+([\w$]+)/.exec(signature)[1], actual = found.get(name);
        if (actual === undefined) add('R7 签名锁定', `${where} 缺少导出 ${name}`);
        else if (actual !== signature.replace(/\s+/g, '')) add('R7 签名锁定', `${where} 的 ${name} 签名被改了：应为 export ${signature}`);
        found.delete(name);
      }
      for (const name of found.keys()) add('R7 签名锁定', `${where} 多了导出 ${name}：导出集合是锁定的`);
    }
  }
  for (const rel of Object.keys(LAYER)) if (!modules.includes(rel)) add('R4 分层', `缺少 ${PLUGIN}/${rel}（L1 §1.1 的模块表）`);

  // R5 清单契约
  let definitions;
  try { definitions = createRequire(import.meta.url)(join(pluginDir, 'lib/definitions.mjs')); } catch (error) { add('R5 清单契约', `加载不了 lib/definitions.mjs：${error.message}`); return problems; }
  if (!isDeepStrictEqual(Object.keys(definitions).sort(), DEFINITIONS)) add('R7 签名锁定', `lib/definitions.mjs 的导出应恰为 ${DEFINITIONS.join('、')}`);
  const { KNOBS, OPERATIONS, READ_ONLY, WAKE_LINES_MIN, WAKE_LINES_MAX, RECALL_LIMIT_MAX, PATTERN_MAX, LIST_LIMIT_MAX, NAME_MAX } = definitions;
  const r5 = message => add('R5 清单契约', message), same = isDeepStrictEqual;
  const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(manifest.version ?? '')?.slice(1).map(Number);
  if (!version || [0, 1, 2].map(k => Math.sign(version[k] - MIN_VERSION[k])).find(Boolean) === -1) r5(`version 须是不低于 ${MIN_VERSION.join('.')} 的 x.y.z，现在是 ${manifest.version}`);
  if (manifest.engines?.coda !== LEVEL) r5(`engines.coda 须为 ${LEVEL}（协议定义 capabilities 的 Level）`);
  if (!same(manifest.uses, USES)) r5(`uses 须恰为 ${JSON.stringify(USES)}`);
  if (!same(manifest.files, FILES)) r5(`files 须恰为 ${JSON.stringify(FILES)}`);
  if (manifest.optionalUses !== undefined) r5('不得有 optionalUses');
  if (manifest.contributes?.setup !== undefined) r5('不得有 contributes.setup');

  const settings = manifest.contributes?.configuration?.properties ?? {};
  if (!same(Object.keys(settings), SETTINGS)) r5(`设置须恰为 ${SETTINGS.join('、')}（按这个顺序）`);
  SETTINGS.forEach((key, order) => { if (settings[key] && settings[key].order !== order) r5(`${key} 的 order 须为 ${order}`); });
  const expectSetting = (key, expected) => {
    for (const [field, value] of Object.entries(expected)) if (settings[key] && !same(settings[key][field], value)) r5(`${key} 的 ${field} 须为 ${JSON.stringify(value)}（definitions.mjs），现在是 ${JSON.stringify(settings[key][field])}`);
  };
  expectSetting('memory.wakeLines', { type: 'integer', default: KNOBS.WAKE_LINES, minimum: WAKE_LINES_MIN, maximum: WAKE_LINES_MAX });
  expectSetting('memory.disabledNames', { type: 'array', default: [] });
  if (settings['memory.disabledNames'] && !same(Object.keys(settings['memory.disabledNames'].items?.properties ?? {}), ['name'])) r5('memory.disabledNames 的每行只存规范名：items.properties 须恰为 name');

  const protocols = manifest.contributes?.protocols ?? [];
  if (protocols.length !== 1 || protocols[0]?.name !== PROTOCOL) r5(`须恰好声明一个协议 ${PROTOCOL}`);
  if (!same(manifest.contributes?.protocolImplementations, [PROTOCOL])) r5(`protocolImplementations 须恰为 ["${PROTOCOL}"]`);
  const protocol = protocols.find(item => item?.name === PROTOCOL) ?? {}, operations = protocol.operations ?? {};
  // 公开的节点记录：封闭 schema，只有机器名与就绪状态。
  for (const [what, schema, keys] of [['spec', protocol.spec, RECORD_SPEC], ['status', protocol.status, RECORD_STATUS]]) {
    if (schema?.additionalProperties !== false || !same(Object.keys(schema?.properties ?? {}), keys)) r5(`记录的 ${what} 须是封闭 schema，字段恰为 ${keys.join('、')}（不公布任何记忆本的名字、项目、日志或摘要）`);
  }
  if (!same(Object.keys(operations), OPERATIONS)) r5(`操作须恰为 ${OPERATIONS.join('、')}（按这个顺序），现在是 ${Object.keys(operations).join('、')}`);
  // 权限：公开工具一组开放给会话；私有流单独一组，不开放给会话，也不夹带操作。
  const capabilities = protocol.capabilities ?? {};
  if (!same(Object.keys(capabilities), ['use', STREAM])) r5(`capabilities 须恰有 use 与 ${STREAM} 两项`);
  if (!same(capabilities.use?.operations, OPERATIONS)) r5(`capabilities.use.operations 须恰为 ${OPERATIONS.join('、')}`);
  if (!same(capabilities.use?.audiences, { plugin: { sessions: true } })) r5('capabilities.use.audiences 须恰为 plugin 且 sessions 为 true');
  if (capabilities.use?.streams !== undefined) r5('capabilities.use 不得含流：私有流不对会话开放');
  const peer = capabilities[STREAM] ?? {};
  if (!same(peer.audiences, { plugin: {} }) || peer.operations !== undefined || peer.read !== undefined || !same(peer.streams, [STREAM])) r5(`capabilities.${STREAM} 须只含流 ${STREAM}，audiences 恰为 plugin 且不写 sessions，不写 operations、read（私有流只给本插件自己）`);
  if (!same(Object.keys(protocol.streams ?? {}), [STREAM])) r5(`streams 须恰有 ${STREAM}`);
  if (manifest.contributes?.friendStreams !== undefined) r5('不得有 contributes.friendStreams：私有流不对好友开放');
  const keysDeep = (node, visit, path = '') => {
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) { visit(key, value, path); keysDeep(value, visit, `${path}/${key}`); }
  };
  let toolBytes = 0;
  for (const name of OPERATIONS) {
    const operation = operations[name];
    if (!operation) continue;
    toolBytes += Buffer.byteLength(JSON.stringify({ name: `memory_engine_${name}`, description: operation.description, inputSchema: operation.input }));
    if (/每个会话|开工前先调|开场先调/.test(operation.description ?? '')) r5(`${name} 的 description 不得要求每个会话无条件先调用`);
    if ((operation.safe === true) !== READ_ONLY.includes(name)) r5(`${name} 的 safe：只读操作（${READ_ONLY.join('、')}）恰好标 safe: true，其余不标`);
    const input = operation.input ?? {};
    if (input.type !== 'object' || input.additionalProperties !== false) r5(`${name} 的 input 根须为 type: object 且 additionalProperties: false`);
    if (!same(input.required ?? [], REQUIRED[name])) r5(`${name} 的 input.required 须为 ${JSON.stringify(REQUIRED[name])}`);
    if (name !== 'list' && (input.properties?.name?.pattern !== NAME_PATTERN || input.properties?.name?.maxLength !== NAME_MAX)) r5(`${name} 的 input 须有 name（pattern ${JSON.stringify(NAME_PATTERN)}、maxLength ${NAME_MAX}）`);
    if (operation.result?.additionalProperties !== false) r5(`${name} 的 result 根须为 additionalProperties: false`);
    keysDeep(input, (key, value, path) => {
      if (['oneOf', 'anyOf', 'allOf', '$ref'].includes(key)) r5(`${name} 的 input 不得用 ${key}`);
      if (path.endsWith('/properties') && key === 'target') r5(`${name} 的 input 不得有 target（会话调用时由宿主路由到本机）`);
      if (path.endsWith('/properties') && key === 'project') r5(`${name} 的 input 不得有 project：1.0 只按名字定位`);
      if (path.endsWith('/properties') && key === 'block' && (value?.type !== 'string' || value?.pattern !== BLOCK_PATTERN)) r5(`${name} 的 block 须为 type: string、pattern: ${JSON.stringify(BLOCK_PATTERN)}`);
    });
  }
  // 宿主列给会话时另加自己的字段（coda plugin check 给出精确字节）；这里按名字、说明与入参 schema 的 JSON 计，同样不得超过上限。
  if (toolBytes > TOOL_BYTES_MAX) r5(`公开工具的说明与入参合计 ${toolBytes} B，超过 ${TOOL_BYTES_MAX} B`);
  const limit = operations.recall?.input?.properties?.limit, pattern = operations.recall?.input?.properties?.pattern, page = operations.list?.input?.properties?.limit;
  if (limit && (limit.minimum !== 1 || limit.maximum !== RECALL_LIMIT_MAX)) r5(`recall 的 limit 须为 1–${RECALL_LIMIT_MAX}（definitions.mjs 的 RECALL_LIMIT_MAX）`);
  if (pattern && pattern.maxLength !== PATTERN_MAX) r5(`recall 的 pattern.maxLength 须为 ${PATTERN_MAX}（definitions.mjs 的 PATTERN_MAX）`);
  if (page && (page.minimum !== 1 || page.maximum !== LIST_LIMIT_MAX)) r5(`list 的 limit 须为 1–${LIST_LIMIT_MAX}（definitions.mjs 的 LIST_LIMIT_MAX）`);
  const wakeLines = operations.wake?.input?.properties?.wakeLines;
  if (wakeLines && (wakeLines.minimum !== 1 || wakeLines.maximum !== WAKE_LINES_MAX)) r5(`wake 的 wakeLines 须为 1–${WAKE_LINES_MAX}（旧库 config 的 WAKE_LINES 可小于 ${WAKE_LINES_MIN}，续页照抄 next）`);
  // 清单的说明文字里给人看的数字，也要等于 definitions.mjs 里的值。
  for (const [what, text, phrase] of [
    ['note 的 description', operations.note?.description, `${KNOBS.ENTRY_CHARS} 字节`],
    ['memory.wakeLines 的 description', settings['memory.wakeLines']?.description, `${KNOBS.WAKE_LINES} 行`],
    ['recall 的 limit 的 description', limit?.description, `${RECALL_LIMIT_MAX}`],
  ]) if (typeof text === 'string' && !text.includes(phrase)) r5(`${what} 须写明「${phrase}」（definitions.mjs 里的值）`);
  return problems;
}

// ---- 规则自检 ----

// 每一条：往插件的临时副本里种一处违规，对应的规则必须报出来；rule 为 null 的是不该报的写法。
// 种子没能改动文件（要替换的文字已经不在了）时直接抛错：那是自检该更新了，不能算作「没被抓到」，更不能算通过。
const edit = (rel, change) => dir => {
  const file = join(dir, PLUGIN, rel), before = readFileSync(file, 'utf8'), after = change(before);
  if (after === before) throw new Error(`种子没有改动 ${rel}`);
  writeFileSync(file, after);
};
const prepend = (rel, text) => edit(rel, source => `${text}\n${source}`);
const append = (rel, text) => edit(rel, source => `${source}\n${text}\n`);
const manifestEdit = change => edit('package.json', text => {
  const manifest = JSON.parse(text);
  change(manifest, manifest.contributes.protocols[0]);
  return JSON.stringify(manifest) === JSON.stringify(JSON.parse(text)) ? text : JSON.stringify(manifest, null, 2);
});
const create = (path, text = '') => dir => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
const SEEDS = [
  [null, '原样的副本', () => {}],
  [null, '注释里的 import 字样', prepend('lib/optmem.mjs', "// import x from 'left-pad'; 另见 import('node:vm')\n/** @param {import('./store.mjs').Store} store */")],
  [null, '字符串、模板、正则里的 import 字样', append('lib/optmem.mjs', "const samples = [\"import a from 'left-pad'\", `import('node:vm') ${1 / 2} require('x')`, /import\\('[^']*'\\)/, 4 / 2 / 1];")],
  [null, 'README 升级一节里提旧引擎', append('README.md', '## 从 0.1.x 升级（续）\n\n旧的 mnemon 索引可以删除。')],
  ['R1', '清单 dependencies', manifestEdit(manifest => { manifest.dependencies = { 'left-pad': '1.3.0' }; })],
  ['R1', '清单 optionalDependencies', manifestEdit(manifest => { manifest.optionalDependencies = {}; })],
  ['R1', 'package-lock.json', create(`${PLUGIN}/package-lock.json`, '{}')],
  ['R1', '第三方包', prepend('main.mjs', "import pad from 'left-pad';")],
  ['R1', '不带 node: 前缀的内置模块', prepend('main.mjs', "import { join } from 'path';")],
  ['R1', '白名单外的内置模块', prepend('lib/service.mjs', "import zlib from 'node:zlib';")],
  ['R1', '指到插件之外', prepend('main.mjs', "import '../../scripts/check-plugins.mjs';")],
  ['R1', '多行 import 的第三方包', prepend('main.mjs', "import {\n  a,\n  b as c,\n} from 'some-package';")],
  ['R1', '再导出第三方包', append('main.mjs', "export * from 'some-package';")],
  ['R1', '动态 import', append('main.mjs', "const lazy = () => import('./lib/store.mjs');")],
  ['R1', 'getBuiltinModule', append('main.mjs', "const os = process.getBuiltinModule('node:os');")],
  ['R1', '.js 文件', create(`${PLUGIN}/lib/extra.js`, 'export const x = 1;\n')],
  ['R2', 'child_process', prepend('lib/store.mjs', "import { spawn } from 'node:child_process';")],
  ['R2', '不带前缀的 https', prepend('lib/service.mjs', "import https from 'https';")],
  ['R2', 'node:sqlite', prepend('lib/store.mjs', "import { DatabaseSync } from 'node:sqlite';")],
  ['R2', 'worker_threads', prepend('lib/service.mjs', "import { Worker } from 'node:worker_threads';")],
  ['R2', 'fetch(', append('lib/service.mjs', "const get = url => fetch(url);")],
  ['R2', 'WebSocket', append('main.mjs', '// 以后可以用 WebSocket 推送')],
  ['R3', '删除清单里的模块', create(`${PLUGIN}/lib/sync.mjs`, 'export const x = 1;\n')],
  ['R3', '删除清单里的目录', create(`${PLUGIN}/.coda/workflows/memory-sync.bpmn`, '<x/>')],
  ['R3', '删除清单里的测试文件名', create(`${TESTS}/lock-child.mjs`, '')],
  ['R3', 'SKILL.md 里的旧工具名', append('skills/research-memory/SKILL.md', '先用 memory_engine_search 查。')],
  ['R3', '代码注释里的旧字样', append('lib/queue.mjs', '// 避免 SQLITE_BUSY')],
  ['R3', '清单里的旧设置', manifestEdit(manifest => { manifest.contributes.configuration.properties['memory.wakeLines'].description += ' autoSync'; })],
  ['R3', '代码里的 0.5 设置名', append('main.mjs', "const shared = raw => raw['memory.shared'];")],
  ['R3', 'SKILL.md 里的旧状态', append('skills/research-memory/SKILL.md', '报 repo_conflict 时按 memory.retired 停用。')],
  ['R3', 'service 里的旧归属函数', append('lib/service.mjs', '// 首写后 repoBind')],
  ['R3', 'README 正文里提旧引擎', prepend('README.md', '索引由 mnemon 派生。')],
  ['R4', 'optmem 碰文件系统', prepend('lib/optmem.mjs', "import { readFileSync } from 'node:fs';")],
  ['R4', 'service 碰文件系统', prepend('lib/service.mjs', "import { readFile } from 'node:fs/promises';")],
  ['R4', 'main 碰文件系统', prepend('main.mjs', "import { existsSync } from 'node:fs';")],
  ['R4', 'lib import main', prepend('lib/service.mjs', "import { activate } from '../main.mjs';")],
  ['R4', 'lib import scripts', prepend('lib/settings.mjs', "import { formatInstructions } from '../scripts/instructions.mjs';")],
  ['R4', 'store import queue', prepend('lib/store.mjs', "import { projectDir } from './queue.mjs';")],
  ['R4', 'store import service', prepend('lib/store.mjs', "import { wake } from './service.mjs';")],
  ['R4', 'instructions 加载引擎', prepend('scripts/instructions.mjs', "import { openStore } from '../lib/store.mjs';")],
  ['R4', 'instructions 读设置', prepend('scripts/instructions.mjs', "import { readSettings } from '../lib/settings.mjs';")],
  ['R4', 'claim 绕过 service 直接写', prepend('scripts/claim.mjs', "import { openStore } from '../lib/store.mjs';")],
  ['R4', 'declarations 加载引擎（同层以上）', prepend('lib/declarations.mjs', "import { openStore } from './store.mjs';")],
  ['R4', 'settings 碰文件系统', prepend('lib/settings.mjs', "import { readFileSync } from 'node:fs';")],
  ['R4', 'optmem import store（向上）', prepend('lib/optmem.mjs', "import { logCount } from './store.mjs';")],
  ['R4', 'settings import queue（同层）', prepend('lib/settings.mjs', "import { projectDir } from './queue.mjs';")],
  ['R4', '模块表里的文件没了', dir => rmSync(join(dir, PLUGIN, 'scripts/instructions.mjs'))],
  ['R5', '操作顺序', manifestEdit((manifest, protocol) => { const { wake, note, ...rest } = protocol.operations; protocol.operations = { note, wake, ...rest }; })],
  ['R5', '多一个操作', manifestEdit((manifest, protocol) => { protocol.operations.where = protocol.operations.recall; })],
  ['R5', 'capabilities 的操作', manifestEdit((manifest, protocol) => { protocol.capabilities.use.operations.pop(); })],
  ['R5', 'sessions', manifestEdit((manifest, protocol) => { protocol.capabilities.use.audiences.plugin.sessions = false; })],
  ['R5', '私有流开放给会话', manifestEdit((manifest, protocol) => { protocol.capabilities.peer.audiences.plugin.sessions = true; })],
  ['R5', '私有流进了 use 组', manifestEdit((manifest, protocol) => { protocol.capabilities.use.streams = ['peer']; delete protocol.capabilities.peer; })],
  ['R5', '私有流组夹带操作', manifestEdit((manifest, protocol) => { protocol.capabilities.peer.operations = ['forget']; protocol.capabilities.use.operations = protocol.capabilities.use.operations.filter(op => op !== 'forget'); })],
  ['R5', '私有流开放给好友', manifestEdit(manifest => { manifest.contributes.friendStreams = ['memory/engine@2/peer']; })],
  ['R5', '多一条流', manifestEdit((manifest, protocol) => { protocol.streams.dump = protocol.streams.peer; })],
  ['R5', '公开记录列出记忆本名单', manifestEdit((manifest, protocol) => { protocol.spec.properties.books = { type: 'string' }; })],
  ['R5', '公开记录的 spec 不封闭', manifestEdit((manifest, protocol) => { delete protocol.spec.additionalProperties; })],
  ['R5', '公开记录的 status 带上条数', manifestEdit((manifest, protocol) => { protocol.status.properties.total = { type: 'integer' }; })],
  ['R5', '协议退回 @1', manifestEdit((manifest, protocol) => { protocol.name = 'memory/engine@1'; manifest.contributes.protocolImplementations = ['memory/engine@1']; })],
  ['R5', 'engines.coda 不是 108', manifestEdit(manifest => { manifest.engines.coda = 107; })],
  ['R5', 'input 里的旧 project 参数', manifestEdit((manifest, protocol) => { protocol.operations.wake.input.properties.project = { type: 'string' }; })],
  ['R5', 'name 没有规范名的 pattern', manifestEdit((manifest, protocol) => { delete protocol.operations.note.input.properties.name.pattern; })],
  ['R5', 'result 不封闭', manifestEdit((manifest, protocol) => { protocol.operations.list.result.additionalProperties = true; })],
  ['R5', '工具描述要求每个会话先调用', manifestEdit((manifest, protocol) => { protocol.operations.wake.description += '每个会话开工前先调用。'; })],
  ['R5', '工具描述超过 12288 B', manifestEdit((manifest, protocol) => { protocol.operations.zoom.description += '展'.repeat(4000); })],
  ['R5', '只读操作没标 safe', manifestEdit((manifest, protocol) => { delete protocol.operations.wake.safe; })],
  ['R5', '写操作标了 safe', manifestEdit((manifest, protocol) => { protocol.operations.note.safe = true; })],
  ['R5', 'additionalProperties', manifestEdit((manifest, protocol) => { protocol.operations.zoom.input.additionalProperties = true; })],
  ['R5', 'input 里的 target', manifestEdit((manifest, protocol) => { protocol.operations.note.input.properties.target = { type: 'string' }; })],
  ['R5', 'input 里的 oneOf', manifestEdit((manifest, protocol) => { protocol.operations.nap.input.oneOf = [{ required: ['block', 'summary'] }, { maxProperties: 0 }]; })],
  ['R5', 'input 深处的 $ref', manifestEdit((manifest, protocol) => { protocol.operations.nap.input.properties.block = { $ref: '#/$defs/block' }; })],
  ['R5', 'block 的 pattern', manifestEdit((manifest, protocol) => { protocol.operations.forget.input.properties.block.pattern = '^\\d+-\\d+'; })],
  ['R5', 'required', manifestEdit((manifest, protocol) => { protocol.operations.nap.input.required = ['block']; })],
  ['R5', '缺 required', manifestEdit((manifest, protocol) => { delete protocol.operations.recall.input.required; })],
  ['R5', '第三项设置', manifestEdit(manifest => { manifest.contributes.configuration.properties['memory.extra'] = { type: 'string', order: 2 }; })],
  ['R5', '设置的顺序', manifestEdit(manifest => { manifest.contributes.configuration.properties['memory.wakeLines'].order = 1; })],
  ['R5', 'wakeLines 的默认值', manifestEdit(manifest => { manifest.contributes.configuration.properties['memory.wakeLines'].default = 100; })],
  ['R5', 'wakeLines 的下限', manifestEdit(manifest => { manifest.contributes.configuration.properties['memory.wakeLines'].minimum = 1; })],
  ['R5', 'disabledNames 的默认值', manifestEdit(manifest => { manifest.contributes.configuration.properties['memory.disabledNames'].default = [{ name: 'x' }]; })],
  ['R5', 'disabledNames 的行多存项目', manifestEdit(manifest => { manifest.contributes.configuration.properties['memory.disabledNames'].items.properties.project = { type: 'string' }; })],
  ['R5', 'list 的 limit 上限', manifestEdit((manifest, protocol) => { protocol.operations.list.input.properties.limit.maximum = 1000; })],
  ['R5', 'wake 的 wakeLines 下限', manifestEdit((manifest, protocol) => { protocol.operations.wake.input.properties.wakeLines.minimum = 8; })],
  ['R5', 'limit 的上限', manifestEdit((manifest, protocol) => { protocol.operations.recall.input.properties.limit.maximum = 50; })],
  ['R5', 'pattern 的长度', manifestEdit((manifest, protocol) => { protocol.operations.recall.input.properties.pattern.maxLength = 1024; })],
  ['R5', '文字里的字节数', manifestEdit((manifest, protocol) => { protocol.operations.note.description = protocol.operations.note.description.replace('560 字节', '280 字节'); })],
  ['R5', '文字里的行数', manifestEdit(manifest => { const setting = manifest.contributes.configuration.properties['memory.wakeLines']; setting.description = setting.description.replace('96 行', '100 行'); })],
  ['R5', 'uses', manifestEdit(manifest => { manifest.uses['coda/machine@1'].push('write'); })],
  ['R5', 'files', manifestEdit(manifest => { manifest.files.push('.coda'); })],
  ['R5', 'optionalUses', manifestEdit(manifest => { manifest.optionalUses = {}; })],
  ['R5', 'contributes.setup', manifestEdit(manifest => { manifest.contributes.setup = { command: 'true' }; })],
  ['R5', 'version', manifestEdit(manifest => { manifest.version = '0.1.9'; })],
  ['R5', 'version 退回 0.5.x', manifestEdit(manifest => { manifest.version = '0.5.9'; })],
  ['R6', 'main 里出现写函数', append('main.mjs', '// 直接调 treePut 更快')],
  ['R6', 'main 里出现认领的写函数', append('main.mjs', '// 启动时先 copyStore')],
  ['R6', 'claim 脚本里出现写函数', append('scripts/claim.mjs', '// 直接 logPrepare 更快')],
  ['R6', 'claim 脚本里用锁', append('scripts/claim.mjs', '// 自己 withBookLock')],
  ['R6', 'optmem 里出现写函数', append('lib/optmem.mjs', 'const logAppend = null;')],
  ['R6', 'store 里出现记忆本锁', append('lib/store.mjs', '// 凭证来自 withBookLock')],
  ['R6', 'main 里用记忆本锁', append('main.mjs', "const run = (lock, ...rest) => lock.withBookLock(...rest);")],
  ['R7', '参数表被改', edit('lib/optmem.mjs', source => source.replace(/export\s+function\s+cover\s*\(/, 'export function cover(alpha, '))],
  ['R7', 'openStore 退回按仓库定位的参数表', edit('lib/store.mjs', source => source.replace(/export\s+async\s+function\s+openStore\s*\(\s*root\b/, 'export async function openStore(repoDir'))],
  ['R7', '认领的写函数丢了锁凭证参数', edit('lib/store.mjs', source => source.replace(/(export\s+async\s+function\s+copyStore\s*\(\s*source,\s*target),\s*lock\)/, '$1)'))],
  ['R7', 'claim 的演练默认被改成写入', edit('lib/service.mjs', source => source.replace(/apply\s*=\s*false/, 'apply = true'))],
  ['R7', 'declarations 多了导出', append('lib/declarations.mjs', 'export async function readAll(root) {}')],
  ['R7', 'service 退回旧的归属导出', append('lib/service.mjs', 'export async function owner(ctx, project) {}')],
  ['R7', 'async 被去掉', edit('lib/store.mjs', source => source.replace(/export\s+async\s+function\s+logCount\b/, 'export function logCount'))],
  ['R7', '默认值被改', edit('lib/service.mjs', source => source.replace(/(export\s+async\s+function\s+wake\s*\([^)]*?)part\s*=\s*1/, '$1part = 2'))],
  ['R7', '导出被删', edit('lib/service.mjs', source => source.replace(/export\s+(async\s+function\s+zoom\b)/, '$1'))],
  ['R7', '多了导出', append('lib/store.mjs', 'export async function logRepair(store, lock) {}')],
  ['R7', '换了导出形式', append('lib/optmem.mjs', 'export const sizeOf = block => block.hi - block.lo;')],
  ['R7', 'definitions 多了导出', append('lib/definitions.mjs', 'export const EXTRA = 1;')],
  ['R7', 'definitions 丢了规范名校验器', edit('lib/definitions.mjs', source => source.replace(/export const isName =/, 'const isName ='))],
];

function selfTest(root, verbose) {
  const failures = [], base = mkdtempSync(join(tmpdir(), 'memory-architecture-'));
  try {
    SEEDS.forEach(([rule, name, seed], index) => {
      const dir = join(base, String(index));
      cpSync(join(root, PLUGIN), join(dir, PLUGIN), { recursive: true });
      try { seed(dir); } catch (error) { failures.push(`${rule ?? '不该报'}「${name}」：${error.message}（自检的种子要跟着更新）`); return; }
      const problems = checkMemoryPlugin(dir);
      if (verbose) console.log(`${rule ?? '不该报'}「${name}」\n${problems.map(problem => `    ${problem}`).join('\n') || '    （没有问题）'}`);
      if (rule === null ? problems.length : !problems.some(problem => problem.startsWith(`${rule} `))) {
        failures.push(`${rule ?? '不该报'}「${name}」：${problems.length ? `报的是 ${JSON.stringify(problems)}` : '没有被抓到'}`);
      }
    });
  } finally { rmSync(base, { recursive: true, force: true }); }
  return failures;
}

// 两边都取 realpath：仓库路径里有符号链接时也认得出自己是被直接运行的，不会什么都不查就以 0 退出。
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const root = resolve(process.env.DICKDA_ROOT || join(dirname(fileURLToPath(import.meta.url)), '../..'));
  const problems = checkMemoryPlugin(root);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  if (process.argv.includes('--self-test')) {
    const failures = selfTest(root, process.argv.includes('--verbose'));
    for (const failure of failures) console.error(`规则自检失败：${failure}`);
    if (failures.length) process.exit(1);
    console.log(`memory 架构规则自检通过：${SEEDS.length} 条种子都得到了预期的结果`);
  } else console.log('memory 架构规则 R1–R7 全部通过');
}

// 从源码里读出插件页面不经协议操作能做的动作，scripts/page-writes.mjs 用。只读文件，不执行插件代码。
// 一个插件一个 TypeScript 程序，名字按符号认（同名的别的变量不会混），跨文件跟着相对路径的 import 走。三种通道：
//   页面消息    模块里 `view.onMessage(处理函数)` 按 `message.type` 分派的名字：逐个比较、switch，或查动作表（`T[type]`、`Object.hasOwn(T, type)`）。
//               同一张表再登记成 `coda.self.handle` 的是同名的同一个动作；页面直接 `coda.self('名字')` 的也按这个名字算。
//   插件服务    `coda.serve(服务名, 处理函数)` 认得的写路由，记成「方法 服务名/路径」；按请求体的字段再分派的，记成「方法 服务名/路径#子动作」。
//   客户端的桥  页面里 `window.coda` 的每个成员，记成「coda.成员」。
// 动作以接收的一侧为准：模块不认的名字页面发了也没用，所以页面发消息、发请求的写法怎么变都漏不掉动作。
// 认不出的写法记成 problems，不略过。
import { globSync, readFileSync } from 'node:fs';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const { SyntaxKind: K } = ts;
const CODE = '**/*.{mjs,cjs,js,jsx,ts,mts,cts,tsx,html}';
/** 打包出来的页面：不扫，扫它的源码。产物和源码对不对得上由各自的检查管：*.page.tsx 的在 build-views.mjs，这里列的在插件自己的测试。 */
export const BUILT = ['remote-browser/view/browser.html'];
/** 桥上自成通道的成员：协议操作走清单的登记与审批；页面消息和 self 在接收的一侧认。 */
const CHANNELS = ['call', 'postMessage', 'self'];
const READS = ['GET', 'HEAD'], WRITES = ['POST', 'PUT', 'PATCH', 'DELETE'];
const TABLE_READS = ['entries', 'keys', 'values', 'hasOwn', 'freeze'];

class Unknown extends Error { constructor(node, text) { super(text); this.node = node; } }

// —— 语法上的小工具 ——
const bare = node => {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))) node = node.expression;
  return node;
};
const outer = node => {
  while (ts.isParenthesizedExpression(node.parent) || ts.isAwaitExpression(node.parent) || ts.isAsExpression(node.parent) || ts.isSatisfiesExpression(node.parent) || ts.isNonNullExpression(node.parent)) node = node.parent;
  return node;
};
const isFunction = node => !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessor(node));
const nameOf = name => ts.isIdentifier(name) || ts.isPrivateIdentifier(name) ? name.text : ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : null;
const walk = (node, visit) => { if (visit(node) !== false) ts.forEachChild(node, child => walk(child, visit)); };
// 一个函数自己的 return（箭头函数的表达式体也算），里面的函数不算。
function returns(fn) {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const found = [];
  walk(fn.body, node => { if (isFunction(node)) return false; if (ts.isReturnStatement(node) && node.expression) found.push(node.expression); });
  return found;
}
const conjuncts = node => { node = bare(node); return ts.isBinaryExpression(node) && node.operatorToken.kind === K.AmpersandAmpersandToken ? [...conjuncts(node.left), ...conjuncts(node.right)] : [node]; };
const comparison = node => ts.isBinaryExpression(node) && ({ [K.EqualsEqualsEqualsToken]: '=', [K.EqualsEqualsToken]: '=', [K.ExclamationEqualsEqualsToken]: '!', [K.ExclamationEqualsToken]: '!' })[node.operatorToken.kind];
const has = (node, test) => { let found = false; walk(node, child => { if (found) return false; if (test(child)) found = true; }); return found; };
const only = statement => ts.isBlock(statement) ? statement.statements.length === 1 ? statement.statements[0] : null : statement;
// 什么也没做就走：空 return、throw，或一个不调用函数的值。
const leaves = statement => { const one = only(statement); return !!one && (ts.isThrowStatement(one) || ts.isBreakStatement(one) || ts.isReturnStatement(one) && !(one.expression && has(one.expression, ts.isCallExpression))); };
// 以 405 回绝。
const refuses = statement => { const one = only(statement); return !!one && (ts.isThrowStatement(one) || ts.isReturnStatement(one)) && has(one, node => ts.isNumericLiteral(node) && node.text === '405'); };

// 页面里内联的脚本、on… 属性，和它用 src 载入的文件。
function pageOf(content) {
  const { document } = new JSDOM(content).window, scripts = [...document.querySelectorAll('script')];
  return {
    inline: [...scripts.filter(one => !one.src && (!one.type || /module|javascript/.test(one.type))).map((one, i) => [`${i + 1}`, one.textContent]),
      ...[...document.querySelectorAll('*')].flatMap(one => [...one.attributes]).filter(one => /^on/i.test(one.name)).map((one, i) => [`${one.name}${i + 1}`, one.value])],
    files: scripts.map(one => one.getAttribute('src')).filter(Boolean),
  };
}
// 一个插件的源码：页面的是清单里各个入口所在的目录和 view/ 下的，连同它们用相对路径导入的；全部代码都当模块看一遍。
function filesOf(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')), id = basename(dir);
  const all = globSync(CODE, { cwd: dir, exclude: name => name === 'node_modules' }).map(file => file.split(sep).join('/')).sort();
  const built = new Set([...BUILT.filter(file => file.startsWith(`${id}/`)).map(file => file.slice(id.length + 1)),
    ...all.filter(file => file.endsWith('.page.tsx')).flatMap(file => ['.js', '.html'].map(end => file.replace(/\.page\.tsx$/, end)))]);
  const sources = all.filter(file => !built.has(file) && !file.endsWith('.preview.ts'));
  const roots = ['view', ...(manifest.contributes?.views ?? []).map(({ entry }) => posix.dirname(posix.normalize(entry)))];
  const views = new Set(sources.filter(file => roots.some(root => root === '.' || file.startsWith(`${root}/`))));
  for (const file of views) {
    const content = readFileSync(join(dir, file), 'utf8');
    const named = file.endsWith('.html') ? pageOf(content).files : ts.preProcessFile(content).importedFiles.map(one => one.fileName).filter(name => /^\.\.?\//.test(name));
    for (const target of named.map(name => posix.join(posix.dirname(file), name))) for (const one of [target, `${target}.ts`, `${target}.tsx`]) if (sources.includes(one)) views.add(one);
  }
  return { views: [...views], modules: sources.filter(file => !file.endsWith('.html')) };
}

/** 读一个插件。返回 { actions: 名字 → 位置, problems: [{ file, line, code, text }], said: 页面里写着的字符串, viewed: 有没有页面 }。 */
export function scanPlugin(dir) {
  const { views, modules } = filesOf(dir);
  const sources = new Map(), actions = new Map(), problems = new Map(), said = new Set();
  const add = (file, content) => sources.set(join(dir, file), content);
  for (const file of new Set([...views, ...modules])) {
    const content = readFileSync(join(dir, file), 'utf8');
    if (!file.endsWith('.html')) { add(file, content); continue; }
    for (const [name, script] of pageOf(content).inline) add(`${file}#${name}.js`, script);
  }
  const inView = file => views.includes(relative(dir, file).split('#')[0]);

  const options = { allowJs: true, noLib: true, types: [], noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve };
  const host = {
    fileExists: file => sources.has(file), readFile: file => sources.get(file), directoryExists: () => true, getDirectories: () => [],
    getSourceFile: (file, target) => sources.has(file) ? ts.createSourceFile(file, sources.get(file), target, true, /x$/.test(file) ? ts.ScriptKind.TSX : /ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS) : undefined,
    getDefaultLibFileName: () => 'lib.d.ts', writeFile() {}, getCurrentDirectory: () => dir, getCanonicalFileName: file => file, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
    // 只跟相对路径：别的包不是插件自己的代码。
    resolveModuleNameLiterals: (names, from) => names.map(({ text: name }) => {
      const at = resolve(dirname(from), name), file = /^\.\.?\//.test(name) ? [at, `${at}.ts`, `${at}.tsx`].find(one => sources.has(one)) : undefined;
      return { resolvedModule: file && { resolvedFileName: file, extension: /\.\w+$/.exec(file)[0], isExternalLibraryImport: false } };
    }),
  };
  const program = ts.createProgram([...sources.keys()], options, host), checker = program.getTypeChecker();
  const files = program.getSourceFiles().filter(file => sources.has(file.fileName));

  const problem = (node, what) => {
    const file = node.getSourceFile(), line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    const code = node.getText(file).replace(/\s+/g, ' ');
    const one = { file: relative(dir, file.fileName), line, code: code.length > 100 ? `${code.slice(0, 99)}…` : code, text: what };
    problems.set(`${one.file} ${node.pos} ${node.end}`, one);
  };
  const guard = (node, work) => { try { work(); } catch (error) { if (!(error instanceof Unknown)) throw error; problem(error.node ?? node, error.message); } };
  const action = (name, node) => { if (!actions.has(name)) actions.set(name, relative(dir, node.getSourceFile().fileName)); };

  // —— 按符号找定义 ——
  const first = new Map(); // 推断类型时 TypeScript 会给同一个定义另造符号，按定义认成一个
  const symbolOf = node => {
    if (!node) return undefined;
    let symbol = ts.isIdentifier(node) && node.parent && ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declaration = symbol?.valueDeclaration;
    if (!declaration) return symbol;
    if (!first.has(declaration)) first.set(declaration, symbol);
    return first.get(declaration);
  };
  const isConst = declaration => ts.isVariableDeclaration(declaration) && !!(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const);
  let index = null;
  const referencesTo = symbol => {
    if (!index) {
      index = new Map();
      for (const file of files) walk(file, node => {
        if (!ts.isIdentifier(node) && !ts.isPrivateIdentifier(node)) return;
        const found = symbolOf(node);
        if (found) { if (!index.has(found)) index.set(found, []); index.get(found).push(node); }
      });
    }
    return index.get(symbol) ?? [];
  };
  // 一个表达式最后是什么：顺着 const、import、对象里的属性找到写出它的那个节点；找不到就是它自己。
  const deref = (node, depth = 0) => {
    node = bare(node);
    if (!node || depth > 20) return node;
    const at = ts.isIdentifier(node) ? node : ts.isPropertyAccessExpression(node) ? node.name : null;
    const declaration = at && symbolOf(at)?.valueDeclaration;
    if (!declaration) return node;
    if (isFunction(declaration) || ts.isClassDeclaration(declaration)) return declaration;
    if (isConst(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer) return deref(declaration.initializer, depth + 1);
    if (ts.isPropertyAssignment(declaration)) return deref(declaration.initializer, depth + 1);
    return node;
  };
  const functionOf = node => { const found = deref(node); return isFunction(found) ? found : null; };
  const literal = node => {
    const found = deref(node);
    if (!found) return null;
    if (ts.isStringLiteralLike(found)) return found.text;
    if (ts.isBinaryExpression(found) && found.operatorToken.kind === K.PlusToken) { const [a, b] = [literal(found.left), literal(found.right)]; return a === null || b === null ? null : a + b; }
    if (ts.isTemplateExpression(found)) {
      const parts = found.templateSpans.map(span => [literal(span.expression), span.literal.text]);
      return parts.some(([value]) => value === null) ? null : found.head.text + parts.flat().join('');
    }
    return null;
  };
  const strings = node => {
    const list = deref(node);
    if (!list || !ts.isArrayLiteralExpression(list)) throw new Unknown(node, '名单要写成字符串数组');
    return list.elements.flatMap(one => {
      if (ts.isSpreadElement(one)) return strings(one.expression);
      const value = literal(one);
      if (value === null) throw new Unknown(one, '名单里的名字是算出来的');
      return [value];
    });
  };
  // 动作表的键：名字 → 值的节点。表建好以后不许再往里加。
  const tableOf = (node, seen = new Set()) => {
    node = bare(node);
    if (ts.isIdentifier(node)) {
      const symbol = symbolOf(node), declaration = symbol?.valueDeclaration;
      if (!declaration || !isConst(declaration) || !ts.isIdentifier(declaration.name) || !declaration.initializer) throw new Unknown(node, '动作表要是 const，并且就地写出来');
      if (!seen.has(symbol)) {
        seen.add(symbol);
        for (const one of referencesTo(symbol)) if (!readsTable(one)) throw new Unknown(outer(one).parent, '动作表建好以后又改了，或交给了别的函数');
      }
      return tableOf(declaration.initializer, seen);
    }
    if (ts.isPropertyAccessExpression(node)) { const found = deref(node); if (found !== node) return tableOf(found, seen); }
    if (ts.isCallExpression(node)) {
      const callee = bare(node.expression);
      if (ts.isPropertyAccessExpression(callee) && callee.expression.getText() === 'Object' && callee.name.text === 'freeze') return tableOf(node.arguments[0], seen);
      if (ts.isPropertyAccessExpression(callee) && callee.expression.getText() === 'Object' && callee.name.text === 'fromEntries') return fromEntries(node.arguments[0]);
      const fn = functionOf(callee);
      if (fn) {
        const found = returns(fn);
        if (!found.length) throw new Unknown(node, '动作表认不出：这个函数没有返回对象');
        return new Map(found.flatMap(one => [...tableOf(one, seen)]));
      }
    }
    if (!ts.isObjectLiteralExpression(node)) throw new Unknown(node, '动作表认不出');
    return new Map(node.properties.flatMap(one => {
      if (ts.isSpreadAssignment(one)) return [...tableOf(one.expression, seen)];
      const key = ts.isComputedPropertyName(one.name) ? literal(one.name.expression) : nameOf(one.name);
      if (key === null) throw new Unknown(one.name, '动作表里的名字是算出来的');
      return [[key, ts.isPropertyAssignment(one) ? one.initializer : ts.isShorthandPropertyAssignment(one) ? one.name : one]];
    }));
  };
  const readsTable = reference => {
    const node = outer(reference), { parent } = node;
    if (ts.isVariableDeclaration(parent) && parent.name === reference) return true;
    if (ts.isSpreadAssignment(parent) || ts.isReturnStatement(parent) || ts.isExportSpecifier(parent) || ts.isImportSpecifier(parent) || ts.isImportClause(parent)) return true;
    if (ts.isCallExpression(parent)) return ts.isPropertyAccessExpression(parent.expression) && parent.expression.expression.getText() === 'Object' && TABLE_READS.includes(parent.expression.name.text);
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) {
      const use = outer(parent).parent;
      return !(ts.isBinaryExpression(use) && use.left === outer(parent) && use.operatorToken.kind >= K.FirstAssignment && use.operatorToken.kind <= K.LastAssignment) && !ts.isDeleteExpression(use);
    }
    return false;
  };
  // Object.fromEntries(名单.map(name => [name, …]))
  const fromEntries = node => {
    const call = bare(node), callee = call && ts.isCallExpression(call) && bare(call.expression), fn = callee && functionOf(call.arguments[0]);
    const pair = fn && returns(fn).length === 1 && bare(returns(fn)[0]), name = fn?.parameters[0]?.name;
    if (!fn || !ts.isPropertyAccessExpression(callee) || callee.name.text !== 'map' || !pair || !ts.isArrayLiteralExpression(pair) || !ts.isIdentifier(name) || symbolOf(bare(pair.elements[0])) !== symbolOf(name))
      throw new Unknown(node, '动作表的展开认不出：只认 名单.map(name => [name, …])');
    return new Map(strings(callee.expression).map(key => [key, pair.elements[1]]));
  };

  // —— 一个处理函数里，哪些名字带着请求的哪一部分 ——
  // `origin(node, 来源的种类, 属性名)` 说从带着某种东西的值上取一个属性、调一个函数得到什么。
  function tracker(propertyOf, callOf = () => undefined) {
    const kinds = new Map();
    const kindOf = node => {
      node = bare(node);
      if (!node) return undefined;
      if (ts.isIdentifier(node)) return kinds.get(symbolOf(node));
      if (ts.isPropertyAccessExpression(node)) return propertyOf(kindOf(node.expression), node.name.text);
      if (ts.isElementAccessExpression(node)) { const key = literal(node.argumentExpression); return key === null ? callOf(node, kindOf) : propertyOf(kindOf(node.expression), key) ?? callOf(node, kindOf); }
      if (ts.isBinaryExpression(node) && [K.QuestionQuestionToken, K.BarBarToken].includes(node.operatorToken.kind)) return kindOf(node.left);
      return callOf(node, kindOf);
    };
    const bind = (name, kind) => {
      if (kind === undefined) return;
      if (ts.isIdentifier(name)) { kinds.set(symbolOf(name), kind); return; }
      if (!ts.isObjectBindingPattern(name)) return;
      for (const one of name.elements) bind(one.name, one.dotDotDotToken ? propertyOf(kind, '...') : propertyOf(kind, nameOf(one.propertyName ?? one.name)));
    };
    const declare = body => walk(body, node => { if (ts.isVariableDeclaration(node) && node.initializer) bind(node.name, kindOf(node.initializer)); });
    return { kindOf, bind, declare };
  }
  // 每处用到带着 kind 的值的地方（最外层的那个表达式），不算定义它的地方。
  const uses = (body, kindOf, visit) => walk(body, node => {
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node) && !ts.isTemplateExpression(node) && !ts.isNewExpression(node) && !ts.isCallExpression(node)) return;
    if (ts.isIdentifier(node) && (ts.isBindingElement(node.parent) || ts.isParameter(node.parent) || ts.isVariableDeclaration(node.parent) && node.parent.name === node || ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) return;
    const kind = kindOf(node);
    if (kind !== undefined) visit(node, kind);
  });
  const calledWith = (call, node) => call.arguments.findIndex(one => bare(one) === node || one === outer(node));

  // —— 页面消息 ——
  function messages(call) {
    const handler = functionOf(call.arguments[0]), names = new Set();
    if (!handler) throw new Unknown(call, '页面消息的处理函数认不出');
    const propertyOf = (kind, name) => kind === 'message' ? name === 'type' ? 'type' : name === '...' ? undefined : 'field' : undefined;
    const { kindOf, bind, declare } = tracker(propertyOf), done = new Set();
    const read = (fn, kinds) => {
      fn.parameters.forEach((parameter, i) => bind(parameter.name, kinds[i]));
      if (done.has(fn)) return;
      done.add(fn);
      declare(fn.body);
      // 名字比对之前就做事，或名字对不上也做事的，做的是什么说不出来。
      let checked = false;
      for (const statement of ts.isBlock(fn.body) ? fn.body.statements : []) {
        if (ts.isIfStatement(statement) || ts.isSwitchStatement(statement) || ts.isTryStatement(statement)) checked ||= ts.isIfStatement(statement) && has(statement.expression, node => kindOf(node) === 'type');
        else if (!checked && (ts.isExpressionStatement(statement) || ts.isVariableStatement(statement)) && has(statement, ts.isCallExpression) && !has(statement, node => kindOf(node) === 'type')) problem(statement, '没看动作名就做事');
      }
      uses(fn.body, kindOf, (node, kind) => guard(node, () => use(node, kind)));
    };
    const use = (node, kind) => {
      const at = outer(node), { parent } = at;
      if (ts.isTypeOfExpression(parent) || ts.isPrefixUnaryExpression(parent)) return;
      const test = comparison(parent), other = test && (parent.left === at ? parent.right : parent.left);
      if (kind === 'field') {
        if (test && literal(other) !== null || ts.isSwitchStatement(parent)) throw new Unknown(parent, '按动作名以外的字段分派');
        return;
      }
      if (kind === 'message') {
        if (ts.isPropertyAccessExpression(parent) || ts.isVariableDeclaration(parent) || ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.QuestionQuestionToken) return;
        if (ts.isElementAccessExpression(parent) && literal(parent.argumentExpression) !== null) return;
        if (ts.isCallExpression(parent)) {
          const callee = bare(parent.expression), i = calledWith(parent, node);
          if (ts.isElementAccessExpression(callee) && kindOf(callee.argumentExpression) === 'type') return; // 动作表里那一项自己的入参
          const fn = functionOf(callee);
          if (fn && i >= 0) { read(fn, parent.arguments.map(one => kindOf(one))); return; }
        }
        throw new Unknown(parent, '整条消息交给了认不出的地方');
      }
      if (test) {
        const name = literal(other);
        if (name === null) throw new Unknown(parent, '动作名是算出来的');
        names.add(name);
        const branch = ts.findAncestor(parent, one => ts.isIfStatement(one.parent) && one.parent.expression === one)?.parent;
        if (branch && (test === '=' ? branch.elseStatement && !ts.isIfStatement(branch.elseStatement) && !leaves(branch.elseStatement) : !leaves(branch.thenStatement))) throw new Unknown(parent, '动作名对不上时也做事');
        return;
      }
      if (ts.isSwitchStatement(parent)) {
        for (const clause of parent.caseBlock.clauses) {
          if (ts.isDefaultClause(clause)) { if (clause.statements.some(one => !leaves(one))) problem(clause, '动作名对不上时也做事'); continue; }
          const name = literal(clause.expression);
          if (name === null) throw new Unknown(clause.expression, '动作名是算出来的');
          names.add(name);
        }
        return;
      }
      if (ts.isElementAccessExpression(parent) && parent.argumentExpression === at) { for (const name of tableOf(parent.expression).keys()) names.add(name); return; }
      if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
        const { expression, name } = parent.expression;
        if (expression.getText() === 'Object' && name.text === 'hasOwn' && parent.arguments[1] === at) { for (const key of tableOf(parent.arguments[0]).keys()) names.add(key); return; }
        if (name.text === 'includes') { for (const key of strings(expression)) names.add(key); return; }
      }
      if (ts.isVariableDeclaration(parent) || ts.isTemplateSpan(parent)) return;
      throw new Unknown(parent, '动作名用在认不出的地方');
    };
    read(handler, ['message']);
    if (!names.size && !problems.size) throw new Unknown(call, '处理函数里没有认出动作名');
    for (const name of names) action(name, call);
  }

  // —— 插件自己的 HTTP 服务 ——
  function service(call) {
    const name = literal(call.arguments[0]), handler = resolveHandler(call.arguments[1]);
    if (name === null) throw new Unknown(call, '服务名是算出来的');
    if (!handler) throw new Unknown(call, '服务的处理函数认不出');
    const routes = new Set(), paths = new Map(), methods = new Set(), subs = new Map();
    let readOnly = false, before = problems.size;
    const propertyOf = (kind, key) => kind === 'request' ? { method: 'method', url: 'address' }[key]
      : kind === 'url' ? key === 'pathname' ? 'path' : undefined
      : kind === 'body' ? key === '...' ? undefined : `field ${key}` : undefined;
    const callOf = (node, kindOf) => {
      if (ts.isNewExpression(node)) return node.expression.getText() === 'URL' && kindOf(node.arguments?.[0]) === 'address' ? 'url' : undefined;
      if (ts.isTemplateExpression(node)) {
        const [a, b, ...more] = node.templateSpans;
        return !more.length && b && !node.head.text && a.literal.text === ' ' && !b.literal.text && kindOf(a.expression) === 'method' && kindOf(b.expression) === 'path' ? 'route' : undefined;
      }
      if (ts.isElementAccessExpression(node)) return kindOf(node.argumentExpression) === 'path' ? 'methods' : kindOf(node.expression) === 'body' ? 'field ?' : undefined;
      if (!ts.isCallExpression(node)) return undefined;
      const callee = bare(node.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        if (kindOf(callee.expression) === 'address') return 'path';
        if (callee.getText() === 'JSON.parse') return 'body';
      }
      // 拿到请求、不回路径与方法的，是在读请求体。
      const at = node.arguments.findIndex(one => kindOf(one) === 'request'), fn = at >= 0 && functionOf(callee);
      if (!fn) return undefined;
      bind(fn.parameters[at]?.name, 'request');
      const found = returns(fn).map(one => kindOf(one)).find(kind => ['path', 'method', 'route', 'url'].includes(kind));
      return fn.parameters[at] && has(fn, one => ts.isAwaitExpression(one) || ts.isForOfStatement(one)) && !found ? answers(fn) ? undefined : 'body' : found;
    };
    // 直接给出回答的是处理函数的一段，不是读请求体的。
    const answers = fn => returns(fn).some(one => has(one, node => ts.isIdentifier(node) && node.text === 'Response')) || has(fn.body, node => ts.isIdentifier(node) && node.text === 'Response');
    const { kindOf, bind, declare } = tracker(propertyOf, callOf), done = new Set();
    // 从这处往外，哪条路由成立才走到这里。
    const routeAt = (node, fallback) => {
      for (let child = node; child && !isFunction(child); child = child.parent) {
        const branch = child.parent;
        if (!branch || !ts.isIfStatement(branch) || branch.thenStatement !== child) continue;
        for (const one of conjuncts(branch.expression)) if (comparison(one) === '=') {
          const value = kindOf(one.left) === 'route' ? literal(one.right) : kindOf(one.right) === 'route' ? literal(one.left) : null;
          if (value !== null) return value;
        }
      }
      return fallback;
    };
    // 外面各层条件里有没有看过路径。
    const within = node => {
      for (let child = node; child && !isFunction(child); child = child.parent) {
        const test = ts.isIfStatement(child.parent) ? child.parent.expression : ts.isConditionalExpression(child.parent) ? child.parent.condition : ts.isBinaryExpression(child.parent) ? child.parent : null;
        if (test && has(test, one => ['path', 'route'].includes(kindOf(one)))) return true;
      }
      return false;
    };
    const read = (fn, kinds, route = null) => {
      fn.parameters.forEach((parameter, i) => bind(parameter.name, kinds[i]));
      if (done.has(fn)) return;
      done.add(fn);
      declare(fn.body);
      for (const statement of ts.isBlock(fn.body) ? fn.body.statements : []) {
        if (!ts.isIfStatement(statement) || !refuses(statement.thenStatement)) continue;
        const tests = conjuncts(statement.expression);
        if (tests.every(one => comparison(one) === '!' && kindOf(one.left) === 'method' && READS.includes(literal(one.right)))) readOnly = true;
      }
      uses(fn.body, kindOf, (node, kind) => guard(node, () => use(node, kind, route)));
    };
    const pathSeen = (key, node) => {
      const test = ts.findAncestor(node, one => ts.isBinaryExpression(one) && one.operatorToken.kind === K.AmpersandAmpersandToken && !(ts.isBinaryExpression(one.parent) && one.parent.operatorToken.kind === K.AmpersandAmpersandToken));
      const reading = !!test && conjuncts(test).some(one => comparison(one) === '=' && kindOf(one.left) === 'method' && READS.includes(literal(one.right)));
      paths.set(key, (paths.get(key) ?? true) && reading);
    };
    const use = (node, kind, route) => {
      const at = outer(node), { parent } = at;
      if (ts.isTypeOfExpression(parent)) return;
      const test = comparison(parent), other = test && (parent.left === at ? parent.right : parent.left);
      const included = ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === 'includes' && parent.arguments[0] === at ? parent.expression.expression : null;
      if (kind.startsWith('field ')) {
        const values = test && literal(other) !== null ? [literal(other)] : ts.isSwitchStatement(parent) ? parent.caseBlock.clauses.filter(ts.isCaseClause).map(one => {
          const value = literal(one.expression);
          if (value === null) throw new Unknown(one.expression, '子动作的名字是算出来的');
          return value;
        }) : [];
        if (ts.isElementAccessExpression(parent) && parent.argumentExpression === at) for (const key of tableOf(parent.expression).keys()) values.push(key);
        if (!values.length) return;
        const where = routeAt(node, route);
        if (where === null) throw new Unknown(parent, '按请求体的字段分派，但认不出是哪条路由');
        subs.set(where, new Set([...subs.get(where) ?? [], ...values]));
        return;
      }
      // 返回出去的，由调用它的地方接着认。
      if (ts.isVariableDeclaration(parent) || ts.isTemplateSpan(parent) || ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) return;
      if (kind === 'request' || kind === 'url' || kind === 'body' || kind === 'address') {
        if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) && kind === 'body' || ts.isBinaryExpression(parent)) return;
        if (ts.isNewExpression(parent) && parent.expression.getText() === 'URL') return;
        if (ts.isCallExpression(parent)) {
          const callee = bare(parent.expression), kinds = parent.arguments.map(one => kindOf(one)), where = routeAt(node, route);
          if (ts.isPropertyAccessExpression(callee) && ['Object', 'JSON', 'console'].includes(callee.expression.getText())) return;
          if (ts.isElementAccessExpression(callee) && kindOf(callee.argumentExpression) === 'path') {
            for (const [path, value] of tableOf(callee.expression)) {
              const fn = functionOf(value);
              if (!fn) throw new Unknown(value, '路由表里这一项认不出');
              read(fn, kinds, `POST ${path}`);
            }
            return;
          }
          const fn = functionOf(callee);
          if (fn) { read(fn, kinds, where); return; }
        }
        throw new Unknown(parent, '请求交给了认不出的地方');
      }
      if (kind === 'methods') return; // 路由表的一项，用路径取它时已经记下
      if (kind === 'method') {
        if (test && literal(other) !== null) {
          methods.add(literal(other));
          if (test === '=' && WRITES.includes(literal(other)) && !within(parent)) throw new Unknown(parent, '按请求方法做事，但认不出是哪条路由');
          return;
        }
        if (included) { if (kindOf(included) !== 'methods') for (const one of strings(included)) methods.add(one); return; }
        throw new Unknown(parent, '请求方法的判断认不出');
      }
      if (kind === 'route') {
        const values = test && literal(other) !== null ? [literal(other)] : included ? strings(included) : ts.isSwitchStatement(parent) ? parent.caseBlock.clauses.filter(ts.isCaseClause).map(one => literal(one.expression)) : [null];
        if (values.includes(null)) throw new Unknown(parent, '路由的判断认不出');
        for (const one of values) routes.add(one);
        return;
      }
      if (test && literal(other) !== null) { pathSeen(literal(other), parent); return; }
      if (ts.isElementAccessExpression(parent) && parent.argumentExpression === at) {
        for (const [path, value] of tableOf(parent.expression)) {
          const list = deref(value);
          if (ts.isArrayLiteralExpression(list)) for (const one of strings(list)) routes.add(`${one} ${path}`);
          else if (functionOf(value)) routes.add(`POST ${path}`);
          else throw new Unknown(value, '路由表里这一项认不出');
        }
        return;
      }
      if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && ['exec', 'test'].includes(parent.expression.name.text)) {
        const pattern = deref(parent.expression.expression);
        if (ts.isRegularExpressionLiteral(pattern)) { pathSeen(pattern.text, parent); return; }
      }
      throw new Unknown(parent, '路径的判断认不出');
    };
    // 不看请求、只给一个固定回答的没有路由。
    const fixed = !ts.isBlock(handler.body) && (() => { const answer = bare(handler.body); let calls = 0; walk(answer, node => { if (ts.isCallExpression(node) || ts.isNewExpression(node)) calls++; }); return calls === 1 && /^(new Response\(|Response\.json\()/.test(answer.getText()); })();
    if (fixed) return;
    read(handler, ['request']);
    if (readOnly) return;
    const used = [...methods].filter(one => WRITES.includes(one));
    for (const [path, reading] of paths) if (!reading) for (const method of used.length ? used : ['任意方法']) routes.add(`${method} ${path}`);
    if (!routes.size) {
      if (problems.size > before) return;
      throw new Unknown(call, '处理函数里没有认出路由');
    }
    for (const route of routes) {
      const [method, path] = [route.slice(0, route.indexOf(' ')), route.slice(route.indexOf(' ') + 1)];
      if (READS.includes(method)) continue;
      const full = `${method} ${name}${path.startsWith('/^') ? ` ${path}` : path}`;
      if (subs.has(route)) for (const sub of subs.get(route)) action(`${full}#${sub}`, call);
      else action(full, call);
    }
  }
  // 处理函数就地写着、是个名字，或是一次调用返回的函数。
  const resolveHandler = node => {
    const direct = functionOf(node);
    if (direct) return direct;
    const made = deref(node), factory = made && ts.isCallExpression(made) && functionOf(made.expression);
    const found = factory ? returns(factory).map(functionOf).filter(Boolean) : [];
    return found.length === 1 ? found[0] : null;
  };

  // 宿主给的方法：插件自己没有定义过的那个。serve 恰收两个参数，别的对象上参数个数对不上的不是它。
  const own = name => (symbolOf(name)?.declarations ?? []).some(one => !ts.isTypeElement(one)), onHost = node => /(^|\.)#?coda$/.test(node.expression.getText());
  const other = (node, call) => node.name.text === 'serve' && call.arguments.length !== 2 && !onHost(node);
  for (const file of files.filter(one => modules.includes(relative(dir, one.fileName)))) walk(file, node => {
    if (ts.isElementAccessExpression(node)) {
      const index = bare(node.argumentExpression), keys = (ts.isConditionalExpression(index) ? [index.whenTrue, index.whenFalse] : [index]).map(literal);
      if (keys.some(key => ['onMessage', 'serve'].includes(key)) || keys.includes(null) && onHost(node)) problem(node, '用下标取宿主的方法，认不出');
    } else if (ts.isBindingElement(node) && !node.initializer && ts.isObjectBindingPattern(node.parent)) {
      if (['onMessage', 'serve'].includes(nameOf(node.propertyName ?? node.name))) problem(node, '把宿主的方法拆出来单独用，认不出');
    } else if (ts.isPropertyAccessExpression(node) && ['onMessage', 'serve'].includes(node.name.text) && !own(node.name) && node.expression.kind !== K.ThisKeyword) {
      const at = outer(node), call = at.parent;
      if (!ts.isCallExpression(call) || call.expression !== at) problem(node, '把宿主的方法拿去别处用，认不出');
      else if (!other(node, call)) guard(call, () => node.name.text === 'serve' ? service(call) : messages(call));
    }
  });

  // —— 页面 ——
  const isBridge = node => {
    node = bare(node);
    if (ts.isIdentifier(node)) return node.text === 'coda';
    if (ts.isPropertyAccessExpression(node)) return /^#?coda$/.test(node.name.text);
    if (ts.isElementAccessExpression(node)) return literal(node.argumentExpression) === 'coda';
    return ts.isCallExpression(node) && ts.isIdentifier(bare(node.expression)) && node.expression.getText() === 'coda';
  };
  const named = name => /^#?coda$/.test(nameOf(name) ?? '');
  // 桥只许叫 coda：改了名字，后面取的成员就认不出了。
  const bridge = node => {
    const at = outer(node), { parent } = at, unclear = () => { throw new Unknown(parent, '把 window.coda 换了名字或交给了认不出的地方'); };
    if (ts.isPropertyAccessExpression(parent) && parent.expression === at) return member(parent.name.text, parent);
    if (ts.isElementAccessExpression(parent) && parent.expression === at) {
      const key = literal(parent.argumentExpression);
      if (key === null) throw new Unknown(parent, '取 window.coda 的哪个成员是算出来的');
      return member(key, parent);
    }
    if (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent)) {
      if (parent.name === node || ts.isIdentifier(parent.name) && named(parent.name)) return;
      if (!ts.isObjectBindingPattern(parent.name)) return unclear();
      for (const one of parent.name.elements) { if (one.dotDotDotToken) unclear(); member(nameOf(one.propertyName ?? one.name), one); }
      return;
    }
    if (ts.isBinaryExpression(parent)) {
      if (parent.operatorToken.kind === K.EqualsToken && !(isBridge(parent.left) && isBridge(parent.right))) unclear();
      if (parent.operatorToken.kind === K.EqualsToken || comparison(parent)) return;
      return unclear();
    }
    if (ts.isShorthandPropertyAssignment(parent) || ts.isBindingElement(parent) && named(parent.propertyName ?? parent.name) && ts.isIdentifier(parent.name) && named(parent.name) || ts.isParameter(parent)) return;
    if (ts.isPropertyAssignment(parent) && (parent.name === node || named(parent.name))) return;
    if (ts.isPrefixUnaryExpression(parent) || ts.isTypeOfExpression(parent) || ts.isIfStatement(parent) || ts.isTypeNode(parent) || ts.isPropertySignature(parent)) return;
    // `const coda = () => window.coda`，用的时候写 coda()。
    if (ts.isArrowFunction(parent) && ts.isVariableDeclaration(parent.parent) && named(parent.parent.name)) return;
    if (ts.isCallExpression(parent) && parent.expression === at) return;
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      let target = deref(parent.expression);
      if (target && ts.isClassDeclaration(target)) target = target.members.find(ts.isConstructorDeclaration);
      const parameter = isFunction(target) && target.parameters[parent.arguments.indexOf(at)];
      if (parameter && named(parameter.name)) return;
    }
    unclear();
  };
  const member = (name, node) => {
    if (name !== 'self') { if (!CHANNELS.includes(name)) action(`coda.${name}`, node); return; }
    const call = outer(node).parent, key = ts.isCallExpression(call) && call.expression === outer(node) ? literal(call.arguments[0]) : null;
    if (key === null) throw new Unknown(node, 'coda.self 的动作名认不出');
    action(key, node);
  };

  // 页面的请求发到哪：能写的只有自己的服务（路由在模块一侧认），别的地址只许读。
  const addresses = (node, depth = 0) => {
    node = bare(node);
    if (!node || depth > 12) throw new Unknown(node, '请求的地址认不出');
    if (node.kind === K.NullKeyword) return [];
    if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse].flatMap(one => addresses(one, depth + 1));
    if (literal(node) !== null) return [literal(node)];
    if (ts.isTemplateExpression(node)) return node.head.text ? [node.head.text] : addresses(node.templateSpans[0].expression, depth + 1);
    if (ts.isCallExpression(node)) {
      const fn = functionOf(node.expression);
      if (fn && returns(fn).length) return returns(fn).flatMap(one => addresses(one, depth + 1));
    }
    if (ts.isIdentifier(node)) {
      const symbol = symbolOf(node), declaration = symbol?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration)) {
        const given = referencesTo(symbol).map(one => one.parent).filter(one => ts.isBinaryExpression(one) && one.operatorToken.kind === K.EqualsToken && symbolOf(one.left) === symbol).map(one => one.right);
        const from = [declaration.initializer, ...given].filter(Boolean);
        if (from.length) return from.flatMap(one => addresses(one, depth + 1));
      }
      if (declaration && ts.isParameter(declaration)) return callers(declaration.parent, node).flatMap(call => addresses(call.arguments[declaration.parent.parameters.indexOf(declaration)], depth + 1));
      if (declaration && ts.isBindingElement(declaration) && ts.isParameter(declaration.parent.parent) && !declaration.dotDotDotToken) {
        const parameter = declaration.parent.parent, key = nameOf(declaration.propertyName ?? declaration.name);
        return callers(parameter.parent, node).flatMap(call => fieldOf(call.arguments[parameter.parent.parameters.indexOf(parameter)], key, depth)).flatMap(one => addresses(one, depth + 1));
      }
    }
    throw new Unknown(node, '请求的地址认不出');
  };
  // 一个对象参数里某一项写的是什么：就地的对象，或某次调用返回的。
  const fieldOf = (node, key, depth) => {
    const found = deref(node);
    if (found && depth < 12 && ts.isObjectLiteralExpression(found)) {
      const one = found.properties.find(property => property.name && nameOf(property.name) === key);
      if (one) return [ts.isPropertyAssignment(one) ? one.initializer : one.name];
    }
    if (found && depth < 12 && ts.isCallExpression(found)) { const fn = functionOf(found.expression); if (fn && returns(fn).length) return returns(fn).flatMap(one => fieldOf(one, key, depth + 1)); }
    if (found && depth < 12 && ts.isIdentifier(found)) {
      const symbol = symbolOf(found), given = referencesTo(symbol).map(one => one.parent).filter(one => ts.isBinaryExpression(one) && one.operatorToken.kind === K.EqualsToken && symbolOf(one.left) === symbol).map(one => one.right);
      if (given.length) return given.flatMap(one => fieldOf(one, key, depth + 1));
    }
    throw new Unknown(node, '请求的地址认不出');
  };
  const callers = (fn, node) => {
    const name = fn.name ?? (ts.isVariableDeclaration(fn.parent) || ts.isPropertyAssignment(fn.parent) ? fn.parent.name : null);
    const found = (name ? referencesTo(symbolOf(name)) : []).map(one => ts.isPropertyAccessExpression(one.parent) && one.parent.name === one ? one.parent : one).filter(one => ts.isCallExpression(one.parent) && one.parent.expression === one).map(one => one.parent);
    if (!found.length) throw new Unknown(node, '请求的地址认不出');
    return found;
  };
  const reading = init => {
    if (!init) return true;
    const found = deref(init);
    return ts.isObjectLiteralExpression(found) && found.properties.every(one => !ts.isSpreadAssignment(one) && (nameOf(one.name) !== 'method' || ts.isPropertyAssignment(one) && READS.includes(literal(one.initializer))));
  };
  const request = node => {
    const at = outer(node), call = at.parent;
    if (!ts.isCallExpression(call) || call.expression !== at) throw new Unknown(call, '把 fetch 拿去别处用，认不出');
    if (call.arguments.some(ts.isSpreadElement)) throw new Unknown(call, '请求的地址认不出');
    let sent;
    try { sent = addresses(call.arguments[0]); } catch (error) { throw error instanceof Unknown ? new Unknown(call, error.message) : error; }
    for (const address of sent) {
      if (/^coda-view:\/\/service\/[^/]/.test(address)) continue;
      if (!/^(coda-view:\/\/(record|blob|view|lib)\/|\.{0,2}\/)/.test(address)) throw new Unknown(call, '请求发到认不出的地址');
      if (!reading(call.arguments[1])) throw new Unknown(call, '页面往自己的服务以外的地址写');
    }
  };
  const global = node => !symbolOf(node)?.declarations?.length;
  for (const file of files.filter(one => inView(one.fileName))) walk(file, node => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) said.add(node.text);
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && /^coda-view:/.test(ts.isTemplateExpression(node) ? node.head.text : node.text)
      && !/^coda-view:\/\/((lib|view|record|blob)\/|service\/[^/])/.test(ts.isTemplateExpression(node) ? node.head.text : node.text)) problem(node, 'coda-view:// 后面的地址认不出');
    if (ts.isIdentifier(node) && ['XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource', 'Request'].includes(node.text) && (global(node) || node.parent.name === node)) problem(node.parent, '页面的请求只认 fetch');
    if (ts.isIdentifier(node) && node.text === 'fetch') {
      const access = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
      if (access ? ['window', 'globalThis', 'self'].includes(node.parent.expression.getText()) : global(node) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) guard(node, () => request(access ? node.parent : node));
      return;
    }
    const property = ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
    if (!property && !(ts.isIdentifier(node) && ts.isTypeElement(node.parent)) && ts.isExpression(node) && isBridge(node) && !(ts.isIdentifier(node) && ts.isCallExpression(outer(node).parent) && outer(node).parent.expression === outer(node))) guard(node, () => bridge(node));
  });
  return { actions, problems: [...problems.values()].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line), said, viewed: views.length > 0 };
}

/** 读 root/plugins 下的全部插件：名字 → scanPlugin 的结果。 */
export const scanPlugins = root => new Map(globSync('plugins/*/package.json', { cwd: root }).sort()
  .map(file => [basename(dirname(file)), scanPlugin(join(root, dirname(file)))]));

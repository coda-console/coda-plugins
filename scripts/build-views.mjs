#!/usr/bin/env node
// 插件页面的编译（试行）：plugins/<id>/view/<名字>.page.tsx → 同目录的 <名字>.html 与 <名字>.js，产物提交进仓库。
// React 与页面库不打进插件，导入改写成 App 自带的 coda-view://lib/v1/ 地址；<名字>.css 内联进 html。
//   node scripts/build-views.mjs           编译并类型检查
//   node scripts/build-views.mjs --watch   改了就重编
//   node scripts/build-views.mjs --check   不写文件：产物过期或类型不对就失败
import { existsSync, globSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const LIB = 'coda-view://lib/v1/';
const MODULES = new Map([['coda/view', `${LIB}view.js`], ['react', `${LIB}react.js`], ['react/jsx-runtime', `${LIB}react-jsx-runtime.js`]]);

export const pageFiles = root => globSync('plugins/*/view/*.page.tsx', { cwd: root }).sort();

const imports = {
  name: 'coda-view',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, ({ path }) => MODULES.has(path) ? { path: MODULES.get(path), external: true }
      : { errors: [{ text: `不能导入 "${path}"：页面只能导入 ${[...MODULES.keys()].join('、')}（同目录的文件用相对路径）` }] });
  },
};

const html = (name, css) => `<!doctype html>
<!-- 由 scripts/build-views.mjs 从 ${name}.page.tsx 生成，不要手改。 -->
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${name}</title>
<link rel="stylesheet" href="${LIB}view.css">
<style>
.coda-view-failed { padding: 24px 16px; text-align: center; color: var(--coda-foreground); font: var(--coda-font-size, 13px)/1.6 var(--coda-font, -apple-system, system-ui, sans-serif); }
.coda-view-failed button { margin-top: 12px; padding: 4px 16px; font: inherit; color: inherit; background: var(--coda-card); border: 1px solid var(--coda-outline); border-radius: var(--coda-radius, 7px); }
</style>
${css === undefined ? '' : `<style>\n${css}</style>\n`}</head>
<body>
<script type="module">
const load = attempt => import('./${name}.js' + (attempt ? '?retry=' + attempt : '')).catch(async error => {
  console.error(error);
  const note = document.createElement('div');
  note.className = 'coda-view-failed';
  // 缺导出（SyntaxError，页面库比这一页旧）和页面库取不到都要更新 App，重试没用；其余是这一页自己没跑起来。
  if (!(error instanceof SyntaxError) && await import('${LIB}view.js').then(() => true, () => false)) {
    const retry = document.createElement('button');
    retry.textContent = '重试';
    retry.onclick = () => { note.remove(); load(attempt + 1); };
    note.append('页面没读出来', document.createElement('br'), retry);
  } else note.textContent = '这个页面要新版 Coda App 才能打开，请更新 App';
  document.body.append(note);
});
load(0);
</script>
</body>
</html>
`;

/** 这些页面（缺省是全部）的产物：相对 root 的路径 → 内容。 */
export async function compileViews(root = ROOT, pages = pageFiles(root)) {
  const outputs = new Map();
  for (const page of pages) {
    const name = basename(page, '.page.tsx'), dir = dirname(page), script = join(dir, `${name}.js`), style = join(root, dir, `${name}.css`);
    const result = await build({
      absWorkingDir: root, entryPoints: [page], outfile: script, write: false, bundle: true, format: 'esm', target: 'safari17.5',
      jsx: 'automatic', charset: 'utf8', tsconfigRaw: {}, logLevel: 'silent', plugins: [imports],
      banner: { js: `// 由 scripts/build-views.mjs 从 ${name}.page.tsx 生成，不要手改。` },
    });
    if (result.outputFiles.length > 1) throw new Error(`${page}：样式写在 ${name}.css 里，不要在代码里导入`);
    outputs.set(script, result.outputFiles[0].text);
    outputs.set(join(dir, `${name}.html`), html(name, existsSync(style) ? readFileSync(style, 'utf8') : undefined));
  }
  return outputs;
}

const differs = (root, [file, text]) => !existsSync(join(root, file)) || readFileSync(join(root, file), 'utf8') !== text;

/** 编译并写出变了的产物，返回写了哪些。 */
export async function buildViews(root = ROOT, pages) {
  const changed = [...await compileViews(root, pages)].filter(output => differs(root, output));
  for (const [file, text] of changed) writeFileSync(join(root, file), text);
  return changed.map(([file]) => file);
}

/** 按页面库副本里的 view.d.ts 检查页面的类型；没有页面或还没有副本时不检查。 */
export function typeProblems(root = ROOT) {
  const files = pageFiles(root).map(file => join(root, file));
  if (!files.length) return [];
  const types = join(root, 'scripts/view-kit/v1/view.d.ts');
  if (!existsSync(types)) {
    console.log('还没有页面库副本（scripts/view-kit/v1/view.d.ts），跳过类型检查');
    return [];
  }
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX, strict: true, noEmit: true, skipLibCheck: true, allowJs: true, types: [],
    lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], paths: { 'coda/view': [types] },
  });
  const host = { getCurrentDirectory: () => root, getCanonicalFileName: file => file, getNewLine: () => '\n' };
  return ts.getPreEmitDiagnostics(program).map(diagnostic => ts.formatDiagnostic(diagnostic, host).trim());
}

export async function viewProblems(root = ROOT) {
  let outputs;
  try { outputs = await compileViews(root); }
  catch (error) { return [error.message]; }
  const stale = [...outputs].filter(output => differs(root, output)).map(([file]) => `${file} 过期了：跑 npm run build:views`);
  return [...stale, ...typeProblems(root)];
}

/** plugins/ 里的源文件改了就调 onChange（页面的依赖不一定在 view/ 里）；编出来的产物和装的依赖不算。 */
export function watchViews(root, onChange) {
  const plugins = join(root, 'plugins');
  const generated = file => /\.(html|js)$/.test(file) && existsSync(join(plugins, file.replace(/\.(html|js)$/, '.page.tsx')));
  let timer;
  const watcher = watch(plugins, { recursive: true }, (_, file) => {
    if (!file || /(^|[/\\])node_modules[/\\]/.test(file) || generated(file)) return;
    clearTimeout(timer);
    timer = setTimeout(onChange, 100);
  });
  return { close() { clearTimeout(timer); watcher.close(); } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [mode] = process.argv.slice(2);
  const report = problems => {
    for (const problem of problems) console.error(problem);
    if (problems.length) process.exitCode = 1;
  };
  const write = async () => { for (const file of await buildViews()) console.log(`已编译 ${file}`); };
  if (mode === '--check') report(await viewProblems());
  else if (mode === '--watch') {
    const rebuild = () => write().catch(error => console.error(error.message));
    await rebuild();
    watchViews(ROOT, rebuild);
  } else if (mode === undefined) {
    await write();
    report(typeProblems());
  } else {
    console.error('用法：node scripts/build-views.mjs [--watch | --check]');
    process.exitCode = 2;
  }
}

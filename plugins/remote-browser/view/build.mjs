// 把 page.html 与 src/ 里的模块拼成 Coda 打开的那一页 browser.html：一个 HTML 文件，脚本内联。模块照样是普通的 ES 模块，测试直接导入。
//   node view/build.mjs           写出 view/browser.html
//   node view/build.mjs --check   browser.html 不是源码拼出来的就以 1 退出
// 每个模块是一个函数作用域，返回它的导出；`import { a } from './x.mjs'` 变成从 x 的那份里取。
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUTPUT = join(here, 'browser.html'), ENTRY = 'main.mjs', TAG = '<script type="module" src="src/main.mjs"></script>';
const IMPORT = /^import\s*\{([^}]*)\}\s*from\s*'\.\/([\w-]+\.mjs)';\s*$/gm;
const scope = file => `__${file.replace(/\W/g, '_')}`;

export async function build() {
  const order = new Map();
  const visit = file => {
    if (order.has(file)) return;
    const source = readFileSync(join(here, 'src', file), 'utf8');
    for (const [, , dependency] of source.matchAll(IMPORT)) visit(dependency);
    order.set(file, source);
  };
  visit(ENTRY);
  const parts = [];
  for (const [file, source] of order) {
    if (/^\s*import\s/m.test(source.replace(IMPORT, ''))) throw new Error(`${file}：只认 import { … } from './x.mjs';`);
    const names = file === ENTRY ? [] : Object.keys(await import(pathToFileURL(join(here, 'src', file))));
    const body = source
      .replace(IMPORT, (_, list, dependency) => `const { ${list.trim().replace(/\s+as\s+/g, ': ')} } = ${scope(dependency)};`)
      .replace(/^export\s+(?=(?:async\s+)?(?:function|class|const|let)\b)/gm, '');
    if (/^export\b/m.test(body)) throw new Error(`${file}：有构建不认识的 export 写法`);
    parts.push(`// ${file}\nconst ${scope(file)} = (() => {\n${body}\nreturn { ${names.join(', ')} };\n})();`);
  }
  const script = `"use strict";\n${parts.join('\n\n')}\n`;
  if (/<\/script/i.test(script)) throw new Error('模块里有 "</script"');
  const page = readFileSync(join(here, 'page.html'), 'utf8');
  if (!page.includes(TAG)) throw new Error(`page.html 须用 ${TAG} 载入入口`);
  const notice = '<!-- 由 view/build.mjs 从 view/page.html 与 view/src/*.mjs 拼成：改那些，再跑 node view/build.mjs。 -->\n';
  return page.replace(/^<!doctype html>\n/i, line => line + notice).replace(TAG, () => `<script>\n${script}</script>`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const html = await build();
  if (!process.argv.includes('--check')) writeFileSync(OUTPUT, html);
  else if (readFileSync(OUTPUT, 'utf8') !== html) { console.error('view/browser.html 过时了：跑 node view/build.mjs'); process.exitCode = 1; }
}

#!/usr/bin/env node
// 在普通浏览器里预览编译后的插件页面（试行）。假数据写在 view/<名字>.preview.ts，页面库用 scripts/view-kit/v1 的副本。
//   node scripts/preview-view.mjs <插件 id>[/<名字>]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildViews, LIB, pageFiles, ROOT, watchViews } from './build-views.mjs';

const FAKE = fileURLToPath(new URL('./view-kit/fake-coda.mjs', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const STATIC = Object.keys(TYPES).filter(extension => !['.html', '.js', '.mjs'].includes(extension));

// 页面里的假桥：排在页面脚本之前装好 window.coda；外框的开关经 postMessage 传进来。
async function bridge(dir, name) {
  const result = await build({
    stdin: { resolveDir: dir, loader: 'js', contents: `
      import data from './${name}.preview.ts';
      import { createFakeCoda } from ${JSON.stringify(FAKE)};
      const query = new URLSearchParams(location.search);
      // 同 App：框和页面一样高，外框滚；看得见的那一块经 --coda-visible-* 告诉页面。
      const { coda, control } = createFakeCoda(data, { platform: query.get('platform') ?? 'mac', theme: query.get('theme') ?? 'light',
        composer: query.get('composer') === '1', onShare: item => parent.postMessage({ shared: item.args }, '*'), onScrollTo: top => parent.postMessage({ scrollTo: top }, '*') });
      window.coda = coda;
      window.codaFake = control;
      document.documentElement.style.background = 'var(--coda-background)';
      addEventListener('DOMContentLoaded', () => new ResizeObserver(() => parent.postMessage({ height: document.body.offsetHeight }, '*')).observe(document.body));
      addEventListener('message', event => {
        if (event.source !== parent) return;
        const { theme, offline, composer, fail, open, visible } = event.data;
        if (theme) control.theme(theme);
        if (offline !== undefined) control.offline(offline ? coda.machines.map(machine => machine.id) : []);
        if (composer !== undefined) control.context({ composer });
        if (fail !== undefined) control.fail('share', fail ? { code: 'conflict', message: '输入框正在填写卡片或流程参数，请先完成或关闭后再试' } : undefined);
        if (open) control.open(open);
        if (visible) for (const [name, value] of Object.entries(visible)) document.documentElement.style.setProperty('--coda-visible-' + name, value + 'px');
      });` },
    bundle: true, write: false, format: 'iife', charset: 'utf8', tsconfigRaw: {}, logLevel: 'silent',
  });
  return result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
}

const shell = (title, path) => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>预览 ${title}</title>
<style>
body { margin: 0; font: 13px/1.5 -apple-system, system-ui, sans-serif; background: #8e8e93; }
#controls { display: flex; flex-wrap: wrap; gap: 6px 16px; align-items: center; padding: 8px 12px; background: #1c1c1e; color: #fff; }
#controls label { display: flex; gap: 4px; align-items: center; }
#error { margin: 0; padding: 8px 12px; background: #7a1f1f; color: #fff; white-space: pre-wrap; }
#screen { margin: 12px auto; max-width: 100%; height: 640px; overflow: auto; }
iframe { display: block; width: 100%; min-height: 100%; border: 0; }
</style>
</head>
<body>
<form id="controls">
<strong>${title}</strong>
<label>外观 <select name="theme"><option value="light">浅色</option><option value="dark">深色</option></select></label>
<label>设备 <select name="platform"><option value="mac">Mac</option><option value="ios">iPhone</option></select></label>
<label>宽度 <select name="width"><option value="360">360</option><option value="760" selected>760</option></select></label>
<label><input type="checkbox" name="offline">断线</label>
<label><input type="checkbox" name="composer" checked>旁边有输入框</label>
<label><input type="checkbox" name="fail">放进输入框会失败</label>
<button type="button" name="back" disabled>点回刚放进去的</button>
<button type="button" name="gone" disabled>点回一条已删掉的</button>
<label><input type="checkbox" name="old">旧版 App（没有页面库）</label>
</form>
<pre id="error" hidden></pre>
<div id="screen"><iframe title="插件页面" sandbox="allow-scripts"></iframe></div>
<script>
const form = document.getElementById('controls'), screen = document.getElementById('screen'), frame = document.querySelector('iframe'), error = document.getElementById('error');
const { theme, platform, width, offline, old, composer, fail, back, gone } = form.elements;
const tell = value => frame.contentWindow.postMessage(value, '*');
const visible = () => tell({ visible: { top: screen.scrollTop, height: screen.clientHeight } });
let shared;
const open = () => {
  screen.style.width = width.value + 'px';
  screen.scrollTop = 0;
  frame.style.height = '';
  frame.src = (old.checked ? '/old' : '') + '/plugin/${path}?platform=' + platform.value + '&theme=' + theme.value + (composer.checked ? '&composer=1' : '');
};
const paint = () => { screen.style.background = theme.value === 'dark' ? '#1e1e1e' : '#f8f8f8'; };
frame.addEventListener('load', () => { visible(); if (offline.checked) tell({ offline: true }); if (fail.checked) tell({ fail: true }); });
addEventListener('message', ({ source, data }) => {
  if (source !== frame.contentWindow) return;
  if (data.height !== undefined) frame.style.height = data.height + 'px';
  if (data.scrollTo !== undefined) screen.scrollTop = data.scrollTo;
  if (data.shared) { shared = data.shared; back.disabled = gone.disabled = false; }
});
screen.onscroll = visible;
theme.onchange = () => { paint(); tell({ theme: theme.value }); };
offline.onchange = () => tell({ offline: offline.checked });
composer.onchange = () => tell({ composer: composer.checked });
fail.onchange = () => tell({ fail: fail.checked });
back.onclick = () => tell({ open: shared });
// 只把认那一条的最后一个参数换成不存在的：外层（来源之类）还在。
gone.onclick = () => tell({ open: { ...shared, [Object.keys(shared).at(-1)]: 'gone' } });
width.onchange = () => { screen.style.width = width.value + 'px'; };
platform.onchange = old.onchange = open;
new EventSource('/events').onmessage = event => {
  const { problem } = JSON.parse(event.data);
  error.hidden = !problem;
  error.textContent = problem ?? '';
  if (!problem) open();
};
paint();
open();
</script>
</body>
</html>
`;

/** 在 127.0.0.1 上起预览服务；target 是 <插件 id>[/<名字>]。返回地址和 close()。 */
export async function startPreview(target, root = ROOT) {
  const [id, wanted] = target.split('/');
  const names = pageFiles(root).filter(file => file.split(sep)[1] === id).map(file => basename(file, '.page.tsx'));
  const name = wanted ?? (names.length === 1 ? names[0] : undefined);
  if (!names.includes(name)) throw new Error(names.length ? `plugins/${id} 的页面有：${names.join('、')}；指定一个：${id}/<名字>` : `plugins/${id}/view/ 里没有 .page.tsx`);
  const dir = join(root, 'plugins', id), view = join(dir, 'view'), library = join(root, 'scripts/view-kit/v1');
  if (!existsSync(join(view, `${name}.preview.ts`))) throw new Error(`缺假数据：plugins/${id}/view/${name}.preview.ts`);
  if (!existsSync(join(library, 'view.js'))) throw new Error('还没有页面库副本：先跑 node scripts/sync-view-kit.mjs <client 仓目录>');
  // 只编这一页；它现在的样子是产物、带假数据的桥和 view/ 里的静态资源，都没变就不刷新，所以别的页面改了、错了都不相干。
  const snapshot = async () => {
    await buildViews(root, [join('plugins', id, 'view', `${name}.page.tsx`)]);
    const files = [`${name}.html`, `${name}.js`, ...readdirSync(view, { recursive: true }).filter(file => STATIC.includes(extname(file))).sort()];
    return [...files.map(file => `${file}\0${readFileSync(join(view, file), 'latin1')}`), await bridge(view, name)].join('\0');
  };
  let shown = await snapshot(), problem;

  const clients = new Set();
  const announce = response => response.write(`data: ${JSON.stringify({ problem })}\n\n`);
  const watcher = watchViews(root, async () => {
    const before = [shown, problem];
    try { shown = await snapshot(); problem = undefined; }
    catch (error) { problem = error.message; console.error(problem); }
    if (shown === before[0] && problem === before[1]) return;
    for (const client of clients) announce(client);
  });

  const server = createServer(async (request, response) => {
    const send = (status, type, body, headers = {}) => { response.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', ...headers }); response.end(body); };
    try {
      const { pathname } = new URL(request.url, 'http://preview');
      if (pathname === '/') return send(200, 'text/html', shell(`${id}/${name}`, `view/${encodeURIComponent(name)}.html`));
      if (pathname === '/events') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        response.write(':\n\n');
        clients.add(response);
        if (problem) announce(response);
        return response.on('close', () => clients.delete(response));
      }
      const [, old = '', area, rest] = /^(\/old)?\/(plugin|lib\/v1)\/(.+)$/.exec(decodeURIComponent(pathname)) ?? [];
      if (!area || old && area === 'lib/v1') return send(404, 'text/plain', '没有这个文件');
      const base = area === 'plugin' ? dir : library, file = resolve(base, rest);
      if (!file.startsWith(base + sep) || !existsSync(file)) return send(404, 'text/plain', '没有这个文件');
      // 页面在没有来源的沙箱里，取脚本算跨源；策略照 App：只有内联与页面自己的地址，不能联网。
      const origin = `http://${request.headers.host}`;
      const headers = {
        'access-control-allow-origin': '*',
        'content-security-policy': `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${origin} blob:; style-src 'unsafe-inline' ${origin}; img-src ${origin} data: blob:; font-src ${origin} data:; connect-src ${origin} data: blob:`,
      };
      const type = TYPES[extname(file)] ?? 'application/octet-stream';
      let body = readFileSync(file);
      if (/\.(html|js|mjs|css)$/.test(file)) body = body.toString().replaceAll(LIB, `${old}/lib/v1/`);
      if (extname(file) === '.html') {
        const script = `<head>\n<script>${await bridge(view, name)}</script>`;
        body = body.replace('<head>', () => script);
      }
      send(200, type, body, headers);
    } catch (error) {
      send(500, 'text/plain', error.message);
    }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close() { watcher.close(); server.closeAllConnections(); server.close(); },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [target] = process.argv.slice(2);
  if (!target) {
    console.error('用法：node scripts/preview-view.mjs <插件 id>[/<名字>]');
    process.exit(2);
  }
  try { console.log(`预览：${(await startPreview(target)).url}`); }
  catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

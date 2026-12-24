// 联调台：真 Chrome 起的受控端，加一个不在 Coda 里打开的视图（假的 window.coda），再用另一个 Chrome 打开它来操作。
// 只访问自己起的 127.0.0.1；资料目录都是临时的。
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import * as main from '../../../plugins/remote-browser/main.mjs';
import { load } from '../../helpers/lifecycle.mjs';
import { Cdp } from '../../../plugins/remote-browser/lib/cdp.mjs';
import { CANDIDATES, located } from '../../../plugins/remote-browser/lib/launch.mjs';
import { friend } from '../../../plugins/remote-browser/lib/remote.mjs';
import { friendOf } from './fake.mjs';

const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const candidates = process.platform === 'darwin' ? [MAC].filter(file => existsSync(file)) : located(CANDIDATES);
export const skip = candidates.length ? false : '这台机器没有装 Chrome 或 Chromium';
export { sleep };
export const until = async (what, find, ms = 6000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const found = await find(); if (found) return found; }
  throw new Error(`没有等到：${what}`);
};

const VIEW = new URL('../../../plugins/remote-browser/view/browser.html', import.meta.url);
// 假的 window.coda：记下页面交来的，`emit` 装作客户端说话。
const bridge = platform => `<script>(() => {
  const listeners = {}, said = window.said = { copied: [], toolbar: [], clipboard: '剪贴板里的字' };
  document.documentElement.classList.add('coda-${platform}');
  window.emit = (name, value) => (listeners[name] ?? []).forEach(each => each(value));
  window.coda = { platform: '${platform}', machine: { id: 'm', name: 'dickda1' }, on: (name, run) => (listeners[name] ??= []).push(run), toolbar: async items => { said.toolbar = items; },
    copy: async text => { said.copied.push(text); }, paste: async () => said.clipboard, scroll: async () => {}, close: async () => {} };
  // 像 iOS 那样：焦点在输入框、inputmode 不是 none 时键盘升起，Coda 把可见高度减掉它盖住的那一截。\`keyboard\` 是它多高，0 是没给。
  window.keyboard = 336;
  let shown = 0, waiting;
  const follow = () => { clearTimeout(waiting); waiting = setTimeout(() => {
    const at = document.activeElement, up = '${platform}' === 'ios' && at?.matches('input, textarea') && at.inputMode !== 'none' ? window.keyboard : 0;
    if (up !== shown) document.documentElement.style.setProperty('--coda-visible-height', innerHeight - (shown = up) + 'px');
  }, 50); };
  for (const name of ['focusin', 'focusout']) document.addEventListener(name, follow, true);
  new MutationObserver(follow).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['inputmode'] });
})()</script>`;

const alive = child => child.exitCode === null && child.signalCode === null;
// 这台机器上带资料目录的进程的命令行。整机的列表可能超过 1 MiB 的默认上限。
export const browsers = () => execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(line => line.includes('--user-data-dir='));
// 还在用资料目录 `dir` 的进程。只比目录名：snap 版的资料在另一处，名字里也带着它。
const using = dir => browsers().filter(line => line.includes(basename(dir)));
// 等它们自己退；到时候还不退的结束掉，再说出来。主进程被结束后，Chrome 的辅助进程要晚一点才退，也等到。
const exited = async (what, children, dir) => {
  try { await until(what, () => !children.some(alive)); } finally {
    for (const child of children.filter(alive)) child.kill('SIGKILL');
    let left;
    await until(what, () => !(left = using(dir)).length).catch(error => { throw new Error(`${error.message}，还留着：\n${left.join('\n')}`); });
  }
};

// `starts`：启动时的检查至多等多久。
export async function open(options) {
  // 开一样，记下怎么收；半路失败与用完关闭都倒着收一遍，一样没收成不耽误别的。
  const undo = [], close = async () => {
    const problems = [];
    for (const each of undo.splice(0).reverse()) try { await each(); } catch (error) { problems.push(error); }
    if (problems.length) throw problems[0];
  };
  try { return Object.assign(await start(options, undo), { close }); }
  catch (error) { await close().catch(problem => console.error(`联调台没有收干净：${problem.message}`)); throw error; }
}
async function start({ pages, port = 0, inject = bridge, starts = 20_000 }, undo) {
  const remove = path => undo.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  const dir = mkdtempSync(join(tmpdir(), 'remote-browser-view-')), snapName = `coda-${basename(dir)}`, children = [], leftovers = [];
  remove(dir);
  remove(join(homedir(), 'snap/chromium/common', snapName));
  let plugin, service, incoming, ended, offline = false, closing = false, barrier = null, server;
  const coda = {
    views: { register() {} }, plugin: { state: dir }, settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) }, put: async () => {},
    serve: async (id, handler) => { service = handler; }, stream: async (kind, name, handler, more) => { incoming = handler; ({ ended } = more); },
    async spawn(command, args, { env } = {}) {
      if (closing) throw new Error('联调台在关');
      // 开新的那一刻，还有没有旧的进程在。
      const starting = command === 'sh' || args.includes('sh');
      if (starting) leftovers.push(...using(dir));
      // 与宿主一样，每个进程自成一组。
      const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: 'pipe', detached: true });
      if (['sh', 'systemd-run'].includes(command)) children.push(child);
      const started = { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal),
        // 按进程退出算：Mac 版 Chrome 带起的更新程序会一直拿着错误输出，等不到它关。
        exited: new Promise((resolve, reject) => { child.once('exit', (code, signal) => { child.stderr.unref(); resolve({ code, signal }); }); child.once('error', reject); }) };
      if (starting) await barrier;
      return started;
    },
  };
  const streams = new Set(), stopped = new Set();
  // 服务的一次请求：谁发的写在路径里。
  const serve = async (request, response, as, path) => {
    if (offline) return request.socket.destroy();
    const gone = new AbortController();
    response.once('close', () => { gone.abort(); streams.delete(response); });
    streams.add(response);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    // `friend-a` 是好友 a，走给好友的入口；停止分享以后，宿主先拒绝。
    const [, who] = as.match(/^friend-(.)$/) ?? [], caller = who ? friendOf(who) : as === 'local' ? { local: true } : { device: as, role: 'client', name: decodeURIComponent(as) };
    if (who && stopped.has(who)) return response.writeHead(403, { 'access-control-allow-origin': '*' }).end(JSON.stringify({ error: { code: 'forbidden', message: '没有授权或已停止' } }));
    const answer = await (who ? incoming : service)(new Request(`http://service${path}`, { method: request.method, ...(request.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) }), { caller, signal: gone.signal });
    response.writeHead(answer.status, { ...Object.fromEntries(answer.headers), 'access-control-allow-origin': '*' });
    if (answer.body) Readable.fromWeb(answer.body).on('error', () => {}).pipe(response); else response.end();
  };
  server = createServer((request, response) => {
    const url = new URL(request.url, 'http://x'), [, as, path] = url.pathname.match(/^\/as\/([^/]+)\/service\/page(\/.*)$/) ?? [];
    if (as) return void serve(request, response, as, path + url.search).catch(() => response.destroy());
    const view = url.pathname.match(/^\/as\/([^/]+)\/view$/);
    if (view) {
      const html = readFileSync(VIEW, 'utf8').replace('coda-view://service/page', `/as/${view[1]}/service/page`);
      return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html.replace('<head>', () => `<head>${inject(url.searchParams.get('platform'))}`));
    }
    if (url.pathname === '/slow.png') return void setTimeout(() => response.writeHead(404).end(), 1500);
    if (url.pathname === '/file.zip') return response.writeHead(200, { 'content-type': 'application/zip' }).end('PK');
    const page = pages[url.pathname];
    // `{ bare }`：没有手机视口声明的电脑版网页，原样给。
    response.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }).end(page?.bare ?? `<meta name=viewport content="width=device-width,initial-scale=1">${page ?? ''}`);
  }).listen(port, '127.0.0.1');
  await once(server, 'listening');
  undo.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  undo.push(async () => { closing = true; await plugin?.stop(); await exited('浏览器进程都退出', children, dir); });
  plugin = await load(main, coda, { platform: 'linux', candidates, snapName });
  // 启动时的检查会真的开一次浏览器，等它关了再开始。
  await until('启动时的检查', () => children.length && !children.some(alive) && existsSync(join(dir, 'browsers.json')), starts);

  const profile = mkdtempSync(join(tmpdir(), 'remote-browser-user-'));
  remove(profile);
  const chrome = spawn('sh', ['-c', 'exec 3<&0 4>&1 0</dev/null 1>/dev/null; exec "$@"', 'sh', candidates[0], '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: ['pipe', 'pipe', 'ignore'] });
  undo.push(() => { chrome.stdin.end(); return exited('操作用的浏览器退出', [chrome], profile); });
  const cdp = new Cdp(chrome.stdin, chrome.stdout), base = `http://127.0.0.1:${server.address().port}`, opened = [];
  cdp.onEvent = () => {};

  return {
    base,
    set offline(value) { offline = value; if (value) for (const each of streams) each.destroy(); },
    dir, leftovers, stopped,
    processes: () => using(dir),
    // 进程起来了，受控端要等到这个 Promise 完成才知道：卡在启动到一半。
    set barrier(value) { barrier = value; },
    ended: rootAuthor => ended({ rootAuthor, record: { kind: 'remote-browser/browser@1', id: 'x' } }),
    // 照 `Remote` 的样子，给 fake.mjs 的 `client` 用。
    remote: { handle: (request, context, from) => (from === friend ? incoming : service)(request, context) },
    kill: () => children.at(-1).kill('SIGKILL'),
    service: (path, body, caller = { local: true }) => service(new Request(`http://service${path}`, { method: 'POST', body: JSON.stringify(body) }), { caller }).then(answer => answer.json()),
    // 像 iPhone（`ios`）或 Mac 那样打开视图。`before` 是页面自己的脚本之前先跑的。
    async view({ platform = 'ios', as = 'local', width = 402, height = 740, dark = false, before } = {}) {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' }), { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      const ask = (method, params = {}) => cdp.send(method, params, sessionId);
      const self = {
        ask,
        async run(expression) {
          const { result, exceptionDetails } = await ask('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        },
        until: (what, expression, ms) => until(what, () => self.run(expression), ms),
        size: (width, height) => ask('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: platform === 'ios' }),
        look: dark => ask('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }),
        async shot() { return Buffer.from((await ask('Page.captureScreenshot', { format: 'png' })).data, 'base64'); },
        // 视图里的一个元素（选择器，或按钮上的字）的中心。
        where: target => self.run(`(() => { const e = document.querySelector(${JSON.stringify(/^[#.[]/.test(target) ? target : '#none')}) ?? [...document.querySelectorAll('button')].find(b => b.textContent.includes(${JSON.stringify(target)}) || b.ariaLabel === ${JSON.stringify(target)});
          if (!e) return null; const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`),
        async press(target) { await self.at(...await until(`「${target}」`, () => self.where(target))); },
        async at(x, y) {
          if (platform === 'ios') {
            await ask('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            await ask('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else for (const type of ['mousePressed', 'mouseReleased']) await ask('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
        },
        // 网页里的一点（网页坐标）。画面铺满了才点：刚改过视口、新画面没到时不收。
        async inPage(x, y) {
          await self.until('画面铺满', '(() => { const [a, b] = ["stage", "picture"].map(id => document.getElementById(id).getBoundingClientRect()); return Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1; })()');
          const [left, top] = await self.run('(() => { const r = document.getElementById("picture").getBoundingClientRect(); return [r.x, r.y]; })()');
          await self.at(left + x, top + y);
        },
        async key(key, { code = `Key${key.toUpperCase()}`, modifiers = 0, keyCode = key.toUpperCase().charCodeAt(0), text } = {}) {
          await ask('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, modifiers, windowsVirtualKeyCode: keyCode, text });
          await ask('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode: keyCode });
        },
        // 用输入法打：先组字，再选定。
        async compose(steps, chosen) {
          for (const text of steps) await ask('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
          await ask('Input.insertText', { text: chosen });
        },
        async goto(path) {
          await self.press('#where');
          await self.run(`(() => { document.getElementById('url').value = ${JSON.stringify(`${base}${path}`)}; document.getElementById('address').requestSubmit(); })()`);
        },
        titled: (title, ms) => self.until(`标题「${title}」`, `document.getElementById('picture').ariaLabel === ${JSON.stringify(`网页画面：${title}`)}`, ms),
        over: () => self.run('document.getElementById("over").hidden ? "" : document.getElementById("over").textContent'),
        close: () => cdp.send('Target.closeTarget', { targetId }),
      };
      opened.push(self);
      await self.size(width, height);
      await self.look(dark);
      if (platform === 'ios') await ask('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await ask('Page.bringToFront');
      await ask('Emulation.setFocusEmulationEnabled', { enabled: true });
      if (before) {
        await ask('Page.enable');
        await ask('Page.addScriptToEvaluateOnNewDocument', { source: before });
      }
      await ask('Page.navigate', { url: `${base}/as/${as}/view?platform=${platform}` });
      // 导航有了回应，文档未必载完：等界面脚本跑过再交出去。正在换页时求值会失败，接着等。
      await until(`视图「${as}」载入`, () => self.run('document.readyState === "complete" && !!document.getElementById("over")')
        .catch(error => { if (!/context|navigated/i.test(error.message)) throw error; }));
      return self;
    },
  };
}

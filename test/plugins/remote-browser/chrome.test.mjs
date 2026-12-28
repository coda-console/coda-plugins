// 真浏览器：机器上有 Chrome 才跑。只访问测试自己起的 127.0.0.1（与同端口的 localhost，当跨域 iframe）。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as main from '../../../plugins/remote-browser/main.mjs';
import { Cdp } from '../../../plugins/remote-browser/lib/cdp.mjs';
import { CANDIDATES, located } from '../../../plugins/remote-browser/lib/launch.mjs';
import { load } from '../../helpers/lifecycle.mjs';
import { client, LOCAL, PHONE, VIEWPORT } from './fake.mjs';
import { controlled, until as wait } from './stage.mjs';

const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const candidates = process.platform === 'darwin' ? [MAC].filter(file => existsSync(file)) : located(CANDIDATES);
const skip = candidates.length ? false : '这台机器没有装 Chrome 或 Chromium';
if (skip) console.log(`跳过真浏览器测试：${skip}`);

const box = (id, top, rest = '') => `id=${id} style="position:absolute;left:20px;top:${top}px;width:200px;height:40px;${rest}"`;
const PAGES = {
  '/': port => `<title>首页</title><body style="margin:0;height:5000px">
    <button ${box('hit', 20)} onclick="document.title='点了'+(window.n=(window.n||0)+1)">点</button>
    <input ${box('name', 80)} type=email oninput="document.title=this.value">
    <select ${box('one', 140)} onchange="document.title='选了'+this.value+typeof codaPick+typeof codaRemoteBrowserTell"><option>甲</option><optgroup label=组><option>乙</option><option disabled>丙</option></optgroup></select>
    <select ${box('many', 200)} multiple oninput="window.i=1" onchange="document.title='多选'+[...this.selectedOptions].map(o=>o.value)+window.i"><option>一</option><option>二</option><option>三</option></select>
    <button ${box('ask', 260)} onclick="document.title='答'+prompt('名字？','甲')">问</button>
    <a ${box('link', 320)} href="/second" target=_blank>新标签</a>
    <button ${box('open', 380)} onclick="open('/second?w','_blank','width=300,height=200')">窗口</button>
    <input ${box('file', 440)} type=file>
    <a ${box('save', 500)} href="/file.zip" download>下载</a>
    <iframe src="/inner" style="position:absolute;left:20px;top:760px;width:300px;height:60px;border:0"></iframe>
    <button ${box('bad', 560)} onclick="location.href='file:///etc/hosts'">坏</button>
    <iframe src="http://localhost:${port}/frame" style="position:absolute;left:20px;top:620px;width:300px;height:120px;border:0"></iframe>`,
  '/frame': () => `<body style="margin:0"><select id=s style="position:absolute;left:10px;top:10px;width:120px;height:40px" onchange="parent.postMessage('',  '*');location.hash=this.value;document.body.append(this.value)"><option>f1</option><option>f2</option></select>
    <input style="position:absolute;left:10px;top:60px;width:120px;height:30px">`,
  '/inner': () => '<body style="margin:0"><select style="width:200px;height:40px"><option>内</option></select>',
  // 弹出后网页才改选项：点开时先得到焦点，计时器排在弹出之后。
  '/changing': () => ['this.prepend(new Option("新"))', 'this.options[1].remove();this.add(new Option("丙"))', 'this.options[1].disabled=true'].map((change, i) =>
    `<select ${box(`s${i}`, 20 + i * 60)} onfocus='setTimeout(()=>{${change};document.title="改了${i}"})' onchange="document.title='选了'+this.value"><option>甲${i}</option><option>乙${i}</option></select>`).join('')
    + `<select ${box('kept', 200)} multiple onchange="document.title='多选'+[...this.selectedOptions].map(o=>o.value)"><option selected disabled>一</option><option>二</option></select>`,
  '/words': () => `<title>选字</title><body style="margin:0;height:3000px" onscroll="document.title='滚到'+Math.round(scrollY)">
    <p ${box('p', 20, 'margin:0')} onclick="getSelection().selectAllChildren(this)">一段正文</p><input ${box('plain', 80)} value=输入框里的字 onfocus="this.select()">
    <input ${box('secret', 140)} type=password value=不能给 onfocus="this.select()"><textarea ${box('low', 560)}>靠下的</textarea>
    <iframe src="/inner-words" style="position:absolute;left:20px;top:200px;width:200px;height:60px;border:0"></iframe>`,
  // 各种写剪贴板的办法；标题说网页收到了什么。
  '/copy': port => `<title>复制</title><body style="margin:0">
    <button ${box('api', 20)} onclick="navigator.clipboard.writeText('码-接口').then(()=>document.title='写了'+(window.n=(window.n||0)+1))">接口</button>
    <button ${box('old', 80)} onclick="const a=document.createElement('textarea');a.value='码-旧办法';document.body.append(a);a.select();document.execCommand('copy');a.remove()">旧办法</button>
    <button ${box('rich', 140)} onclick="navigator.clipboard.write([new ClipboardItem({'text/plain':new Blob(['第一行\\n  第二行'],{type:'text/plain'}),'text/html':new Blob(['<b>富</b>'],{type:'text/html'})})])">富文本</button>
    <button ${box('late', 200)} onclick="setTimeout(()=>navigator.clipboard.writeText('码-晚到').then(()=>alert('已复制')),800)">晚到又弹窗</button>
    <button ${box('long', 260)} onclick="navigator.clipboard.writeText('长'.repeat(100001))">太长</button>
    <button ${box('image', 320)} onclick="const c=document.createElement('canvas');c.width=c.height=2;c.toBlob(b=>navigator.clipboard.write([new ClipboardItem({'image/png':b})]).then(()=>document.title='图写了'))">图</button>
    <input ${box('field', 380)} value=码-选中的 onfocus="this.select()">
    <iframe src="http://localhost:${port}/copy-frame" style="position:absolute;left:20px;top:440px;width:200px;height:40px;border:0"></iframe>`,
  // 明文网页没有剪贴板接口。`x` 开头的取消了复制。
  '/plain': () => `<title>明文</title><body style="margin:0"><input ${box('field', 20)} value=明文码 onfocus="this.select()">
    <button ${box('same', 80)} onclick="field.select();document.execCommand('copy')">复制</button>
    <button ${box('xcopy', 140)} onclick="stop=1;field.select();document.execCommand('copy');stop=0;document.title='取消复制'">取消复制</button>
    <button ${box('xcut', 200)} onclick="stop=1;field.select();document.execCommand('cut');stop=0;document.title='取消剪切'">取消剪切</button>
    <button ${box('own', 260)} onclick="own=1;document.execCommand('copy');own=0">自己写</button>
    <button ${box('cut', 320)} onclick="field.select();document.execCommand('cut')">剪切</button>
    <script>let stop = 0, own = 0; for (const name of ['copy', 'cut']) addEventListener(name, event => { if (stop || own) event.preventDefault(); if (own) event.clipboardData.setData('text/plain', '自己写的'); });</script>`,
  // 抬手被网页取消，Chrome 不会替它给焦点。
  '/rich': () => `<title>富文本</title><body style="margin:0;font:20px/40px monospace"><input ${box('other', 20)} oninput="document.title='错了'">
    <div ${box('area', 80)} contenteditable oninput="document.title=this.textContent"><b><span id=inner>里面的字</span></b></div>
    <script>area.addEventListener('touchend', event => event.preventDefault(), { passive: false })</script>`,
  // 一串字拆在几个标签里；到链接、按钮、换行为止。
  '/split': () => `<title>拆开</title><body style="margin:0;font:20px/40px monospace">
    <div ${box('a', 20, 'white-space:nowrap')}>码 <span>4/0</span><b>Ab<i>-C</i></b><span style="display:inline-block">_d</span><a href="#x">复制</a> 后面</div>
    <div ${box('b', 80, 'white-space:nowrap')}>一行<br>二行</div>
    ${['hidden', 'style="visibility:hidden;font-size:0"', 'style="font-size:0"', 'style="position:absolute;width:1px;height:1px;overflow:hidden"', 'style="visibility:hidden"'].map((how, i) =>
      `<div ${box(`h${i}`, 140 + i * 60, 'white-space:nowrap')}><span>AB</span><span ${how}>IGNORED</span><span>123</span></div>`).join('')}
    <div style="position:absolute;left:20px;top:440px;width:30px">AB <b>123</b></div>
    <div ${box('t', 520, 'white-space:nowrap')}><span>AB</span><span style="opacity:0">IGNORED</span><span>123</span></div>
    <div ${box('k', 580, 'white-space:nowrap')}><span>AB</span><button style="position:absolute;left:40px;width:60px;height:40px">钮</button><span style="margin-left:90px">123</span></div>`,
  '/press': port => `<title>长按</title><body style="margin:0;font:20px/40px monospace">
    <p ${box('code', 20, 'margin:0;white-space:nowrap')}>码： 4/0Ab-C_d 后面</p><input ${box('only', 80)} readonly value="只读 码"><input ${box('empty', 140)}><input ${box('secret', 200)} type=password value=不能给>
    <div ${box('still', 260, 'user-select:none')}>不让选</div><div ${box('own', 320)}>自己处理</div><div ${box('host', 380)}></div><button ${box('held', 500)}>按住验证</button>
    <iframe src="http://localhost:${port}/press-frame" style="position:absolute;left:20px;top:440px;width:200px;height:40px;border:0"></iframe>
    <script>own.addEventListener('touchstart', event => event.preventDefault(), { passive: false });
      host.attachShadow({ mode: 'open' }).innerHTML = '<span>影子-码</span>';</script>`,
  '/press-frame': () => '<body style="margin:0;font:20px/40px monospace">框架-码',
  '/copy-frame': () => `<body style="margin:0"><button style="width:200px;height:40px" onclick="const a=document.createElement('textarea');a.value='码-框架里';document.body.append(a);a.select();document.execCommand('copy');a.remove()">框架</button>`,
  '/inner-words': () => '<body style="margin:0"><input value=框架里的字 onfocus="this.select()" style="width:200px;height:40px">',
  '/wide': () => ({ bare: `<!doctype html><meta charset=utf-8><title>宽</title><body style="margin:0;height:4000px"><input autofocus ${box('q', 20, 'width:600px')}><script>q.focus();requestAnimationFrame(()=>requestAnimationFrame(()=>document.title='画好了'));addEventListener('click',e=>{const v=visualViewport;if(e.target!==q)document.title=[e.pageX,e.pageY,v.pageLeft,v.pageTop,v.scale]})</script>` }),
  // 自己处理触摸的网页：取消触摸，Chrome 就不再合成 click。标题记下网页收到了第几次抬手，和收到的可信 click 数。
  '/touchy': port => `<body style="margin:0"><script>
      let ends = 0, clicks = 0;
      const show = () => document.title = ends + '抬' + clicks + '点';
      const own = (element, cancel, act) => {
        element.addEventListener(cancel, event => event.preventDefault(), { passive: false });
        element.addEventListener('touchend', act);
      };
      addEventListener('touchend', () => { ends++; show(); });
      addEventListener('click', event => { if (event.isTrusted) clicks++; show(); });
      addEventListener('touchmove', event => { if (event.touches[0].clientX === 120) document.title = '滑到120'; });
    </script>
    <input ${box('end', 20)}><input ${box('start', 80)}><input ${box('idle', 140)}><input ${box('plain', 200)}>
    <div ${box('rich', 260)} contenteditable><p style="margin:0;height:40px">字</p></div>
    <button ${box('bold', 320)}>粗</button><div ${box('host', 380)}></div>
    <iframe src="http://localhost:${port}/touchy-frame" style="position:absolute;left:20px;top:440px;width:200px;height:40px;border:0"></iframe>
    <script>
      own(end, 'touchend', () => end.focus());
      own(start, 'touchstart', () => start.focus());
      own(idle, 'touchend', () => {});
      own(rich, 'touchend', () => rich.focus());
      own(bold, 'touchend', () => {});
      const inner = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('input'));
      own(inner, 'touchend', () => inner.focus());
    </script>`,
  '/touchy-frame': () => `<body style="margin:0"><input id=q style="width:200px;height:40px"><script>
    q.addEventListener('touchend', event => { event.preventDefault(); q.focus(); });</script>`,
  // 网页自己读身份，报给测试的服务。`?` 后面写的是哪一处读的。顶层页画出第一帧才报：在那之前 Chrome 把点按直接丢掉，网页收不到。
  '/who': port => `<body onclick="window.open('/who?popup')"><script>
      // iframe 一开始还没有大小，等排好版再读；别的一载入就读。
      setTimeout(() => {
        const body = JSON.stringify({ at: location.search.slice(1), ua: navigator.userAgent, brands: navigator.userAgentData?.brands.map(each => each.brand).join(), webdriver: navigator.webdriver,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone, screen: [screen.width, screen.height], inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight] });
        const tell = () => fetch('http://127.0.0.1:${port}/told', { method: 'POST', body });
        if (location.search === '?top') requestAnimationFrame(() => requestAnimationFrame(tell)); else tell();
      }, location.search === '?frame' ? 300 : 0);
      if (location.search === '?top') document.write('<iframe src="http://localhost:${port}/who?frame"></iframe>');
    </script>`,
  '/print': () => `<title>打印</title><button ${box('go', 20)} onclick="print();document.title='接着走'">打印</button><input ${box('after', 80)} oninput="document.title=this.value">`,
  '/second': () => '<title>第二页</title><h1>第二页</h1><select style="position:absolute;left:20px;top:140px;width:200px;height:40px"><option>子</option></select>',
};
let server, dir, snapDir, plugin, service, put = [], children = [], told = [], asked = [];
const coda = {
  views: { register() {} }, plugin: {},
  settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) },
  put: async (record, value) => { if (record.kind === 'coda/resource@1') put.push(value.spec.resources[0]); },
  serve: async (id, handler) => { service = handler; }, stream: async () => {},
  async spawn(command, args, { env } = {}) {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: 'pipe', detached: true });
    if (command === 'sh' || command === 'systemd-run') children.push(child);
    return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal),
      // 按进程退出算：Mac 版 Chrome 带起的更新程序会一直拿着错误输出，等不到它关。
      exited: new Promise((resolve, reject) => { child.once('exit', (code, signal) => { child.stderr.unref(); resolve({ code, signal }); }); child.once('error', reject); }) };
  },
};
const remote = { handle: (...given) => service(...given) };
const until = (what, find, ms = 4000, why) => wait(what, find, ms, why);
const size = jpeg => { for (let i = 2; i < jpeg.length; i += 2 + jpeg.readUInt16BE(i + 2)) if ([192, 193, 194].includes(jpeg[i + 1])) return [jpeg.readUInt16BE(i + 7), jpeg.readUInt16BE(i + 5)]; };
const tapAt = async (page, x, y) => { await page.input([{ type: 'touch', phase: 'start', points: [{ id: 0, x, y }] }, { type: 'touch', phase: 'end', points: [] }]); };
const tap = (page, top) => tapAt(page, 60, top + 20);
const titled = (page, title) => until(`标题「${title}」`, () => page.events('page').at(-1)?.title === title, undefined, () => `现在是「${page.events('page').at(-1)?.title}」`);
let opened = 0;
const phone = async (path = '/', viewport = VIEWPORT, zone) => {
  const page = client(remote, PHONE, { acks: true }), answer = await page.connect(viewport, { zone });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await page.view();
  if (path) {
    // 上一条用例可能就停在同一页：网址带上第几次打开，等的就是这一次的新文档。
    const url = `http://127.0.0.1:${server.address().port}${path}?opened=${++opened}`;
    await page.act({ action: 'goto', url });
    await until('载入', () => { const now = page.events('page').at(-1); return now.url === url && !now.loading; });
    await sleep(300);
  }
  return page;
};

before(async () => {
  if (skip) return;
  server = createServer((request, response) => {
    const url = new URL(request.url, 'http://x');
    if (url.pathname === '/told') return void request.toArray().then(body => { told.push(JSON.parse(Buffer.concat(body))); response.end(); });
    if (url.pathname === '/who') asked.push({ at: url.search.slice(1), headers: request.headers });
    if (url.pathname === '/file.zip') return response.writeHead(200, { 'content-type': 'application/zip' }).end('PK');
    response.setHeader('content-type', 'text/html; charset=utf-8');
    const page = PAGES[url.pathname]?.(server.address().port);
    response.end(page?.bare ?? `<meta name=viewport content="width=device-width,initial-scale=1">${page ?? ''}`);
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  dir = mkdtempSync(join(tmpdir(), 'remote-browser-chrome-'));
  coda.plugin.state = dir;
  const snapName = `coda-${basename(dir)}`;
  snapDir = join(homedir(), 'snap/chromium/common', snapName);
  plugin = await load(main, coda, { platform: 'linux', candidates, snapName });
  await until('启动时的检查', () => children.length && children.every(child => child.exitCode !== null || child.signalCode !== null) && existsSync(join(dir, 'browsers.json')) && readFileSync(join(dir, 'browsers.json'), 'utf8').includes('"problem":null'), 20_000);
});
after(async () => {
  if (skip) return;
  await plugin.stop();
  server.close();
  server.closeAllConnections();
  await until('浏览器进程都退出', () => children.every(child => child.exitCode !== null || child.signalCode !== null));
  for (const made of [dir, snapDir]) rmSync(made, { recursive: true, force: true, maxRetries: 5 });
});

test('画面：停着时给两倍像素的清晰图，滚动时出流，停下来又补清晰图', { skip }, async t => {
  const page = await phone();
  const full = each => each.still && size(each.jpeg)[0] === 780, still = await until('清晰图', () => page.frames().findLast(full));
  assert.deepEqual(size(still.jpeg), [780, 1688]);
  assert.ok(page.frames().every(each => Math.abs(size(each.jpeg)[1] / size(each.jpeg)[0] - 844 / 390) < 0.01), '没有只画了一截的');
  const from = page.read.length, started = Date.now(), first = page.seq;
  for (let i = 0; i < 30; i++) {
    await page.input([{ type: 'touch', phase: i === 0 ? 'start' : 'move', points: [{ id: 0, x: 200, y: 700 - i * 15 }] }]);
    await sleep(16);
  }
  const came = () => page.read.slice(from).filter(each => each.type === 2), cast = () => came().filter(each => !each.still);
  // Chrome 做完、画面送到都要时间：手指还按着，等到了再抬。
  await until('滚动时的两帧', () => cast().length >= 2, undefined, async () => `这次手势发了 ${page.seq - first} 批；客户端收齐 ${came().length} 帧：${came().map(each => `${each.number}${each.still ? '静止' : ''}`).join('、') || '没有'}\n${await controlled(started)}`);
  await page.input([{ type: 'touch', phase: 'end', points: [] }]);
  assert.ok(cast().length >= 2, `只有 ${cast().length} 帧`);
  assert.deepEqual(size(cast().at(-1).jpeg), [390, 844]);
  t.diagnostic(`滚动 ${Date.now() - started} 毫秒出 ${cast().length} 帧，单帧约 ${Math.round(cast().at(-1).jpeg.length / 1024)} KB；清晰图 ${Math.round(still.jpeg.length / 1024)} KB`);
  await until('停下来的清晰图', () => full(page.frames().at(-1)) && page.frames().at(-1).number > still.number);
  // 滚动条淡出那一阵之后就该没有了。
  await sleep(1500);
  const settled = page.frames().length;
  await sleep(1000);
  assert.equal(page.frames().length, settled, `停住了 1 秒又来了 ${page.frames().length - settled} 帧`);
});

test('点按、焦点、打字、按键', { skip }, async () => {
  const page = await phone();
  await tap(page, 20);
  await titled(page, '点了1');
  await tap(page, 80);
  await until('焦点', () => page.events('focus').at(-1)?.input === 'email');
  await page.input([{ type: 'text', text: 'ab中' }, { type: 'key', phase: 'down', key: 'Backspace' }, { type: 'key', phase: 'up', key: 'Backspace' }, { type: 'key', phase: 'down', key: 'c' }, { type: 'key', phase: 'up', key: 'c' }]);
  await titled(page, 'abc');
  await tap(page, 20);
  await until('失去焦点', () => page.events('focus').at(-1)?.editable === false);
});

test('下拉框：单选、optgroup、多选、跨域 iframe；网页看不到我们的东西', { skip }, async () => {
  const page = await phone(), offered = () => until('选项', () => page.events('select').at(-1)?.select);
  await tap(page, 140);
  let select = await offered();
  assert.deepEqual(select.options.map(({ label, group, disabled, selected }) => [label, group, disabled, selected]), [['甲', null, false, true], ['乙', '组', false, false], ['丙', '组', true, false]]);
  assert.deepEqual(select.rect, { x: 20, y: 140, width: 200, height: 40 });
  await page.act({ action: 'select', id: select.id, indexes: [1] });
  await titled(page, '选了乙undefinedundefined');
  await tap(page, 200);
  select = await until('多选', () => page.events('select').at(-1)?.select?.multiple && page.events('select').at(-1).select);
  await page.act({ action: 'select', id: select.id, indexes: [0, 2] });
  await titled(page, '多选一,三1');
  await tapAt(page, 60, 650);
  select = await until('iframe 里的', () => page.events('select').at(-1)?.select?.options[0].label === 'f1' && page.events('select').at(-1).select);
  assert.deepEqual(select.rect, { x: 30, y: 630, width: 120, height: 40 });
  assert.equal((await page.act({ action: 'select', id: select.id, indexes: [1] })).status, 200);
  await tapAt(page, 60, 650);
  await until('选中的留着', () => page.events('select').at(-1)?.select?.options[1].selected);
  await page.act({ action: 'select', id: page.events('select').at(-1).select.id, indexes: null });
  await tapAt(page, 60, 780);
  await until('同源 iframe 里的', () => page.events('select').at(-1)?.select?.options[0].label === '内');
  await tapAt(page, 60, 695);
  await until('iframe 里的焦点', () => page.events('focus').at(-1)?.editable);
});

test('下拉框弹出后网页改了选项：按元素选；移除、禁用的不选也不选别的', { skip }, async () => {
  const page = await phone('/changing');
  const open = async (top, first) => { await tap(page, top); return (await until(`选项「${first}」`, () => page.events('select').at(-1)?.select?.options[0].label === first && page.events('select').at(-1))).select.id; };
  let id = await open(20, '甲0');
  await titled(page, '改了0');
  assert.equal((await page.act({ action: 'select', id, indexes: [1] })).status, 200);
  await titled(page, '选了乙0');
  for (const i of [1, 2]) {
    id = await open(20 + i * 60, `甲${i}`);
    await titled(page, `改了${i}`);
    assert.equal((await page.act({ action: 'select', id, indexes: [1] })).body.error.code, 'select_gone');
    await sleep(200);
    assert.equal(page.events('page').at(-1).title, `改了${i}`);
  }
  id = await open(200, '一');
  assert.equal((await page.act({ action: 'select', id, indexes: [0, 1] })).status, 200);
  await titled(page, '多选一,二');
});

test('弹窗、新标签、窗口、文件、下载、不许去的地方', { skip }, async () => {
  const page = await phone(), first = page.events('tabs').at(-1).active;
  await tap(page, 260);
  const { dialog } = await until('弹窗', () => page.events('dialog').at(-1)?.dialog && page.events('dialog').at(-1));
  assert.deepEqual([dialog.kind, dialog.message, dialog.default], ['prompt', '名字？', '甲']);
  await page.act({ action: 'dialog', accept: true, text: '乙' });
  await titled(page, '答乙');
  for (const top of [320, 380]) {
    const from = page.read.length;
    await tap(page, top);
    await titled(page, '第二页');
    const tabs = page.events('tabs').at(-1);
    assert.equal(tabs.tabs.length, 2);
    await until('新页的画面', () => page.read.slice(from).some(each => each.type === 2 && each.still && size(each.jpeg)[0] === 780));
    await tap(page, 140);
    await until('新页里的下拉框', () => page.events('select').at(-1)?.select?.options[0].label === '子');
    await page.act({ action: 'close-tab', tab: tabs.active });
    await until('回到原来那页', () => page.events('tabs').at(-1).active === first);
    await sleep(200);
  }
  await tap(page, 440);
  await until('文件选择', () => page.events('file').length);
  await tap(page, 500);
  assert.equal((await until('下载', () => page.events('download')[0])).name, 'file.zip');
  await tap(page, 560);
  await sleep(500);
  assert.equal(page.events('page').at(-1).title, '答乙');
  for (const url of ['file:///etc/hosts', 'chrome://version']) assert.equal((await page.act({ action: 'goto', url })).body.error.code, 'blocked_scheme');
});

test('后退前进、打不开的网址、电脑版', { skip }, async () => {
  const page = await phone(), base = `http://127.0.0.1:${server.address().port}`;
  await page.act({ action: 'goto', url: `${base}/second` });
  await titled(page, '第二页');
  await until('能后退', () => page.events('page').at(-1).back);
  await page.act({ action: 'back' });
  await titled(page, '首页');
  await until('能前进', () => page.events('page').at(-1).forward);
  await page.act({ action: 'forward' });
  await titled(page, '第二页');
  await page.act({ action: 'goto', url: 'http://127.0.0.1:1/' });
  await until('出错', () => page.events('error').at(-1)?.code === 'navigation_failed');
  await page.act({ action: 'desktop', on: true });
  await until('电脑版的画面', () => { const last = page.frames().findLast(each => each.still); return last && size(last.jpeg)[0] === 2560; });
  await page.act({ action: 'desktop', on: false });
});

test('取选中的文字：正文、输入框、框架里的；密码框不给', { skip }, async () => {
  const page = await phone('/words');
  for (const [top, text] of [[20, '一段正文'], [80, '输入框里的字'], [140, ''], [200, '框架里的字']]) {
    await tap(page, top);
    await sleep(400);
    assert.deepEqual((await page.act({ action: 'selection' })).body, { text });
  }
});

test('网页写了剪贴板：把字说一次；标签页、焦点与网页都不受影响', { skip }, async () => {
  const page = await phone('/copy'), told = () => page.events('copied').map(({ text }) => text);
  const { tabs } = page.events('tabs').at(-1);
  let count = 0;
  const says = async (what, text) => {
    await until(what, () => told().length > count);
    await sleep(300);
    assert.deepEqual(told().slice(count++), [text], what);
  };
  for (const [top, text] of [[20, '码-接口'], [20, '码-接口'], [80, '码-旧办法'], [140, '第一行\n  第二行'], [260, null], [440, '码-框架里']]) {
    await tap(page, top);
    await says(text ?? '太长', text);
  }
  // 复制完马上弹窗的，答了弹窗才说得出来。
  await tap(page, 200);
  await until('弹窗', () => page.events('dialog').at(-1)?.dialog);
  await page.act({ action: 'dialog', accept: true });
  await says('晚到', '码-晚到');
  // Ctrl+C 也算（Mac 版 Chrome 不认它）；读过以后网页的焦点还在。
  await tap(page, 380);
  await until('焦点', () => page.events('focus').at(-1)?.editable);
  if (process.platform === 'linux') {
    await page.input([{ type: 'key', phase: 'down', key: 'c', code: 'KeyC', modifiers: 2 }, { type: 'key', phase: 'up', key: 'c', code: 'KeyC', modifiers: 2 }]);
    await says('Ctrl+C', '码-选中的');
  }
  assert.equal(page.events('focus').at(-1).editable, true);
  // 图片没有文字，不说。
  await tap(page, 320);
  await titled(page, '图写了');
  await sleep(400);
  assert.equal(told().length, count);
  assert.deepEqual(page.events('tabs').at(-1).tabs.map(tab => tab.id), tabs.map(tab => tab.id));
});

test('手指长按：选中没有空格的一整串，说选了什么；不该选的都不说', { skip }, async () => {
  const page = await phone('/press'), said = () => page.events('picked').map(({ text, editable }) => [text, editable]);
  const press = async (x, top, ms = 700) => {
    const from = said().length;
    await page.input([{ type: 'touch', phase: 'start', points: [{ id: 0, x, y: top + 20 }] }]);
    await sleep(ms);
    await page.input([{ type: 'touch', phase: 'end', points: [] }]);
    await sleep(200);
    return said().slice(from);
  };
  assert.deepEqual(await press(100, 20), [['4/0Ab-C_d', false]]);
  assert.deepEqual((await page.act({ action: 'selection' })).body, { text: '4/0Ab-C_d' });
  for (const [what, x, top, expected] of [['只读输入框', 60, 80, [['只读 码', false]]], ['空输入框', 60, 140, [['', true]]], ['密码框', 60, 200, [['', true]]],
    ['影子里的', 40, 380, [['影子-码', false]]], ['跨域框架里的', 40, 440, [['框架-码', false]]],
    ['不让选的', 40, 260, []], ['网页自己处理触摸的', 40, 320, []], ['按钮', 60, 500, []], ['空白处', 300, 600, []]]) assert.deepEqual(await press(x, top), expected, what);
  assert.deepEqual(await press(100, 20, 100), [], '点一下');
  await page.input([{ type: 'touch', phase: 'start', points: [{ id: 0, x: 100, y: 40 }] }, { type: 'touch', phase: 'move', points: [{ id: 0, x: 100, y: 70 }] }]);
  await sleep(700);
  await page.input([{ type: 'touch', phase: 'end', points: [] }]);
  // 拖着的手指刚抬起就换连接，Chrome 有时不再把触摸交给这个标签页里的网页：等抬手做完，别带累后面的用例。
  await sleep(200);
  assert.equal(said().length, 6, '滑开了');
});

test('手指长按拆在几个标签里的一串字：按在哪一段都是整串', { skip }, async () => {
  const page = await phone('/split');
  // 每个字宽约 12：「码」占两格、空格一格，后面是 4/0Ab-C_d 与链接。
  const code = 20 + 36;
  for (const [x, top, text] of [[code + 6, 20, '4/0Ab-C_d'], [code + 42, 20, '4/0Ab-C_d'], [code + 66, 20, '4/0Ab-C_d'], [code + 90, 20, '4/0Ab-C_d'], [code + 112, 20, '复制'], [30, 80, '一行'],
    // 夹着看不见的字：不占地方的跳过，占着地方的看上去是一段空。
    [50, 140, 'AB123'], [50, 200, 'AB123'], [50, 260, 'AB123'], [50, 320, 'AB123'], [26, 320, 'AB123'], [26, 380, 'AB'], [26, 440, 'AB'],
    // 透明的字、绝对定位但看得见的按钮，都隔开。
    [146, 520, '123'], [26, 520, 'AB'], [152, 580, '123']]) {
    const from = page.events('picked').length;
    await page.input([{ type: 'touch', phase: 'start', points: [{ id: 0, x, y: top + 20 }] }]);
    await until(`长按 ${x}`, () => page.events('picked').length > from);
    await page.input([{ type: 'touch', phase: 'end', points: [] }]);
    await sleep(200);
    assert.equal(page.events('picked').at(-1).text, text, `按在 ${x},${top}`);
  }
});

test('网页取消了复制、剪切：剪贴板里的旧字不当成新复制的；明文网页也一样', { skip }, async () => {
  for (const host of ['127.0.0.1', '0.0.0.0']) {
    const page = await phone('/plain'), told = () => page.events('copied').map(({ text }) => text);
    const url = `http://${host}:${server.address().port}/plain?${host}`;
    await page.act({ action: 'goto', url });
    await until('载入', () => { const now = page.events('page').at(-1); return now.url === url && !now.loading; });
    await sleep(300);
    let count = 0;
    const says = async (top, text) => { await tap(page, top); await until(text, () => told().length > count); await sleep(300); assert.deepEqual(told().slice(count++), [text], host); };
    await says(80, '明文码');
    for (const [top, title] of [[140, '取消复制'], [200, '取消剪切']]) {
      await tap(page, top);
      await titled(page, title);
      await sleep(400);
      assert.equal(told().length, count, `${host} ${title}`);
    }
    // 同样的字真的又复制了一次，照说。
    await says(80, '明文码');
    await says(260, '自己写的');
    await says(320, '明文码');
  }
});

test('长按富文本里的一小段：焦点进了编辑区才给粘贴，字落在那里，不落在原来的输入框', { skip }, async () => {
  const page = await phone('/rich');
  await tap(page, 20);
  await until('原来的焦点', () => page.events('focus').at(-1)?.input === 'text');
  await page.input([{ type: 'touch', phase: 'start', points: [{ id: 0, x: 60, y: 100 }] }]);
  await until('长按', () => page.events('picked').length);
  await page.input([{ type: 'touch', phase: 'end', points: [] }]);
  await sleep(200);
  const [{ text, editable, at }] = page.events('picked');
  assert.deepEqual([text, editable], ['里面的字', true]);
  // 选中的被换掉。
  await page.input([{ type: 'text', text: '贴', at }]);
  await titled(page, '贴');
});

test('正在输入的框滚进视口，回答它在视口里的上下边；不在输入时没有', { skip }, async () => {
  const page = await phone('/words');
  assert.deepEqual((await page.act({ action: 'reveal' })).body, { box: null });
  await tap(page, 560);
  await until('焦点', () => page.events('focus').at(-1)?.editable);
  assert.deepEqual((await page.act({ action: 'reveal' })).body, { box: { top: 560, bottom: 600 } });
  await page.input([{ type: 'wheel', x: 200, y: 400, dx: 0, dy: 900 }]);
  await titled(page, '滚到900');
  const { box } = (await page.act({ action: 'reveal' })).body;
  assert.ok(box.top >= 0 && box.bottom <= VIEWPORT.height, JSON.stringify(box));
});

// 这两条排在双指放大那条前面：双指之后，Chrome 不再把触摸事件交给这个标签页里的网页，只剩 click。
test('网页取消了触摸又自己聚焦输入框：点一次说一次，在焦点之后', { skip }, async () => {
  const page = await phone('/touchy');
  let count = 0;
  const said = async (what, top) => {
    await tap(page, top);
    count++;
    await until(what, () => page.events('tap').length === count);
    await sleep(400);
    assert.equal(page.events('tap').length, count, what);
    assert.equal(page.events('focus').at(-1).editable, true, what);
    assert.equal(page.read.findLastIndex(each => each.event?.type === 'tap') > page.read.findLastIndex(each => each.event?.type === 'focus'), true, what);
  };
  await said('touchend 里取消', 20);
  await said('已经聚焦的再点一次', 20);
  await said('touchstart 里取消', 80);
  await said('富文本', 260);
  await said('shadow DOM 里的', 380);
  await titled(page, '5抬0点');
  await said('跨域 iframe 里的', 440);
  await said('普通输入框只说一次', 200);
  await titled(page, '6抬1点');
});

test('网页取消了触摸：没有聚焦、滑动、双指、长按都不说', { skip }, async () => {
  const page = await phone('/touchy'), touch = (phase, ...points) => page.input([{ type: 'touch', phase, points: points.map(([x, y], id) => ({ id, x, y })) }]);
  const silent = async (what, ends) => {
    await until(what, () => page.events('page').at(-1).title === `${ends}抬0点`);
    await sleep(400);
    assert.equal(page.events('tap').length, 0, what);
  };
  await tap(page, 140);
  await silent('没有聚焦', 1);
  const slide = async (top, ...xs) => {
    await touch('start', [40, top + 20]);
    for (const x of xs) {
      await touch('move', [x, top + 20]);
      // 机器忙时 Chrome 把连着的几次移动并成最后一次：等网页收到最远的这次再往回滑，不然它看到的是原地点了一下。
      if (x === 120) await titled(page, '滑到120');
      else await sleep(16);
    }
    await touch('end');
  };
  await slide(80, 60, 90, 120, 150);
  await silent('滑动', 2);
  await slide(80, 60, 90, 120, 90, 60, 40);
  await silent('滑出去又回到原处', 3);
  await touch('start', [40, 100]);
  await touch('start', [40, 100], [120, 100]);
  await touch('end', [40, 100]);
  await touch('end');
  await silent('双指', 5);
  await touch('start', [40, 100]);
  await sleep(700);
  await touch('end');
  await silent('长按', 6);
  // 上面这几下网页都聚焦了输入框：点别处、点没有聚焦的那个，也不算点到它。
  assert.equal(page.events('focus').at(-1).editable, true);
  await tap(page, 320);
  await silent('点按钮', 7);
  await tap(page, 140);
  await silent('点另一个没有聚焦的', 8);
});

test('没有手机视口声明的网页缩着显示：点按、双指放大后再点都落在看见的地方；点到输入框才说', { skip }, async () => {
  const page = await phone('/wide'), k = VIEWPORT.width / 980;
  // 新网页的第一帧到了才知道它缩着，也才看得见要点哪里：等它画好、清晰图也到了再点。图可能比标题先到，从它载入完算起，之前的是上一个网页的。
  await titled(page, '画好了');
  const { url } = page.events('page').at(-1), from = page.read.findIndex(({ event }) => event?.type === 'page' && event.url === url && !event.loading);
  await until('新网页的画面', () => page.read.slice(from).some(each => each.type === 2 && each.still));
  // 点视口里的一处，网页收到的要就是那里看见的：按网页收到点按时的缩放与偏移算。回答点在网页的哪里、当时的缩放。
  const lands = async (x, y) => {
    const title = () => page.events('page').at(-1).title, before = title();
    await tapAt(page, x, y);
    const [a, b, left, top, scale] = (await until('网页收到点按', () => title() !== before && title())).split(',').map(Number), at = [left + x / scale, top + y / scale];
    assert.ok(Math.abs(a - at[0]) <= 2 && Math.abs(b - at[1]) <= 2, `看见的是 ${at.map(Math.round)}，点在了 ${a},${b}（缩放 ${scale}）`);
    return [a, b, scale];
  };
  const [x, y] = await lands(500 * k, 700 * k);
  assert.ok(Math.abs(x - 500) <= 2 && Math.abs(y - 700) <= 2, `该点在 500,700，点在了 ${x},${y}`);
  assert.equal(page.events('tap').length, 0);
  await tapAt(page, 300 * k, 40 * k);
  await until('点到输入框', () => page.events('tap').length === 1);
  assert.equal(page.read.findIndex(each => each.event?.type === 'tap') > page.read.findLastIndex(each => each.event?.type === 'focus'), true);
  await tapAt(page, 300 * k, 40 * k);
  await until('再点一次也说', () => page.events('tap').length === 2);
  // 双指张开到两倍，再点原来那一处。机器忙时 Chrome 认出双指晚、缩放生效也晚，放大多少、手指下是哪里都会差一些，只要求真的放大了。
  const fingers = gap => [{ id: 1, x: 200 - gap / 2, y: 300 }, { id: 2, x: 200 + gap / 2, y: 300 }];
  await page.input([{ type: 'touch', phase: 'start', points: fingers(100) }]);
  for (let gap = 104; gap <= 200; gap += 4) { await page.input([{ type: 'touch', phase: 'move', points: fingers(gap) }]); await sleep(16); }
  await page.input([{ type: 'touch', phase: 'end', points: [] }]);
  await sleep(400);
  const [, , scale] = await lands(200, 300);
  assert.ok(scale > k * 1.2, `没有放大：${scale}`);
});

// 刚打开的浏览器里马上打开首页；`hook` 在连上之前装。
const atOnce = async hook => {
  const page = client(remote, LOCAL, { acks: true });
  await page.connect();
  await page.act({ action: 'clear' });
  hook?.();
  await page.connect();
  await page.view();
  await page.act({ action: 'goto', url: `http://127.0.0.1:${server.address().port}/` });
  return page;
};
// 打进去的字由网页写成标题，这样改的标题只有我们的脚本会报。
const alive = async page => {
  await titled(page, '首页');
  await until('载入', () => page.events('page').at(-1).loading === false);
  await sleep(300);
  await tap(page, 80);
  await until('焦点', () => page.events('focus').at(-1)?.input === 'email');
  await page.input([{ type: 'text', text: 'a@b.c' }]);
  await titled(page, 'a@b.c');
};

test('一连上就打开网页：标题与焦点照样说', { skip }, async () => { await alive(await atOnce()); });

// 网页进程忙时，绑定会排到新文档的脚本后面。这里扣住标签页自己的那个绑定，看着新文档的脚本跑过了再放行；
// `missed`：换网页的事件也没有收到，只剩绑定生效这一个补跑的时机。
for (const missed of [false, true]) test(`一连上就打开网页，绑定比脚本晚到新文档${missed ? '，换网页的事件也漏了' : ''}：标题与焦点照样说`, { skip }, async t => {
  const { send } = Cdp.prototype, contexts = new Set();
  let held = null;
  const page = await atOnce(() => t.mock.method(Cdp.prototype, 'send', function (method, params, session, ...rest) {
    const pass = given => send.call(this, method, given, session, ...rest);
    if (method === 'Runtime.addBinding' && !held) {
      const { onEvent } = this;
      this.onEvent = (name, event, from) => {
        if (from === session && name === 'Runtime.executionContextCreated') contexts.add(event.context.id);
        if (!(missed && from === session && name === 'Page.frameNavigated')) onEvent(name, event, from);
      };
      return new Promise((resolve, reject) => { held = { session, release: () => pass(params).then(resolve, reject),
        ask: (contextId, expression) => send.call(this, 'Runtime.evaluate', { contextId, expression, returnByValue: true }, session).then(({ result }) => result.value, () => null) }; });
    }
    // 登记的脚本在每个新文档里跑完，留下一句当时有没有绑定；补跑的不带这句。
    if (method === 'Page.addScriptToEvaluateOnNewDocument' && session === held?.session) return pass({ ...params, source: `${params.source};globalThis.ran = { path: location.pathname, bound: 'codaRemoteBrowserTell' in globalThis }` });
    return pass(params);
  }));
  await until('标签页登记绑定', () => held);
  const context = await until('新文档里登记的脚本跑过', async () => {
    for (const id of contexts) if (await held.ask(id, 'globalThis.ran?.path') === '/') return id;
  });
  await until('新文档载入', () => page.events('page').at(-1)?.loading === false && page.events('page').at(-1).url.endsWith('/'));
  // 换网页引起的补跑，这时最多还差一个来回：问过两次就在它后面了。
  await held.ask(context, '0');
  assert.deepEqual(await held.ask(context, '({ ...ran, now: "codaRemoteBrowserTell" in globalThis, installed: "codaDocument" in globalThis })'), { path: '/', bound: false, now: false, installed: false }, '放行之前，脚本跑过而绑定还没到');
  held.release();
  await until('绑定生效后补跑脚本', () => held.ask(context, 'globalThis.codaDocument === document'));
  await alive(page);
  assert.equal(await held.ask(context, 'ran.path'), '/', '还是那个文档，没有刷新');
});

test('接管、关闭后重开原来的标签页、崩溃后能重开', { skip }, async () => {
  const page = await phone('/second'), taker = client(remote, LOCAL, { acks: true });
  await page.act({ action: 'new-tab', url: `http://127.0.0.1:${server.address().port}/` });
  await titled(page, '首页');
  await until('浏览器', () => put.at(-1).values[0].value.startsWith('我的 iPhone'));
  const { tabs } = page.events('tabs').at(-1);
  await taker.connect();
  await taker.view();
  await until('被接管', () => page.events('taken')[0]?.by === '本机' && page.ended);
  await taker.act({ action: 'close' });
  assert.equal(taker.events('exit')[0].reason, 'closed');
  assert.notEqual(children.at(-1).exitCode, null);
  const again = await phone(null);
  await until('原来的标签页', () => again.events('tabs').at(-1).tabs.map(tab => tab.title).join() === tabs.map(tab => tab.title).join());
  assert.equal(again.events('page').at(-1).title, '首页');
  children.at(-1).kill('SIGKILL');
  await until('崩溃', () => again.events('exit')[0]?.reason === 'crashed');
  const last = await phone(null);
  await until('又开了', () => last.events('page').at(-1)?.title === '首页');
  const profile = children.at(-1).spawnargs.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert.equal(existsSync(profile), true);
  assert.equal((await last.act({ action: 'clear' })).status, 200);
  assert.equal(existsSync(profile), false);
});

test('打印：网页接着往下走，还能打字', { skip }, async () => {
  const page = await phone('/print');
  await tap(page, 20);
  await titled(page, '接着走');
  await tap(page, 80);
  await until('焦点', () => page.events('focus').at(-1)?.editable);
  await page.input([{ type: 'text', text: '还能打字' }]);
  await titled(page, '还能打字');
});

test('关掉最后一个标签页：留下一个空白页，浏览器还在', { skip }, async () => {
  const page = await phone('/second'), { tabs } = page.events('tabs').at(-1);
  for (const { id } of tabs) assert.equal((await page.act({ action: 'close-tab', tab: id })).status, 200);
  await until('空白页', () => { const now = page.events('tabs').at(-1).tabs; return now.length === 1 && now[0].url === '' && !tabs.some(tab => tab.id === now[0].id); });
  await sleep(1000);
  assert.equal(page.ended, false);
  await page.act({ action: 'goto', url: `http://127.0.0.1:${server.address().port}/second` });
  await titled(page, '第二页');
});

const headless = process.platform === 'linux' ? false : '这里的 Chrome 是无头启动的（不在桌面上弹窗口），身份与正式的不同，只在 Linux 上验';
test('网页读到的身份：普通的 Linux Chrome，顶层页、跨源 iframe、新窗口一致', { skip: skip || headless }, async t => {
  await (await phone(null)).act({ action: 'close' });
  const page = await phone(null, { width: 1200, height: 800, dpr: 2, mobile: false }, 'Pacific/Auckland');
  // 平常大小的窗口，和拉得比屏幕还大的。
  for (const [width, height] of [[1200, 800], [2600, 1500]]) {
    await page.act({ action: 'viewport', viewport: { width, height, dpr: 2, mobile: false } });
    told.length = asked.length = 0;
    await page.act({ action: 'goto', url: `http://127.0.0.1:${server.address().port}/who?top` });
    await until('前两处报了', () => told.length === 2);
    await page.input(['down', 'up'].map(phase => ({ type: 'mouse', phase, x: 600, y: 700, button: 'left', clicks: 1 })));
    await until('三处都报了', () => told.length === 3);
    t.diagnostic(JSON.stringify(told));
    for (const at of ['top', 'frame', 'popup']) {
      const { ua, brands, webdriver, zone, screen, inner, outer } = told.find(each => each.at === at), { headers } = asked.find(each => each.at === at);
      assert.match(ua, /^Mozilla\/5\.0 \(X11; .*Linux x86_64\) .* Chrome\/[\d.]+ Safari\/537\.36$/, at);
      assert.equal(headers['user-agent'], ua, at);
      assert.doesNotMatch(`${brands} ${Object.entries(headers)}`, /Headless/i, at);
      assert.match(headers['sec-ch-ua'], /Chrom/, at);
      assert.deepEqual([webdriver, zone], [false, 'Pacific/Auckland'], at);
      for (const size of [inner, outer]) assert.ok(size[0] <= screen[0] && size[1] <= screen[1], `${at}：窗口 ${size}，屏幕 ${screen}`);
    }
    assert.equal(new Set(told.map(each => each.ua + each.brands)).size, 1);
    assert.equal(new Set(asked.map(({ headers }) => headers['sec-ch-ua'] + headers['sec-ch-ua-platform'] + headers['sec-ch-ua-mobile'])).size, 1);
  }
  await page.act({ action: 'close' });
});

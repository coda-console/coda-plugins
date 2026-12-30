// 视图对着真 Chrome 跑通：机器上有 Chrome 才跑。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { open, skip, sleep, until } from './stage.mjs';
import { Cdp } from '../../../plugins/remote-browser/lib/cdp.mjs';

if (skip) console.log(`跳过视图的真浏览器测试：${skip}`);
const box = (id, top, rest = '') => `id=${id} style="position:absolute;left:20px;top:${top}px;width:200px;height:40px;${rest}"`;
const PAGES = {
  '/': `<title>首页</title><body style="margin:0;height:4000px" onscroll="clearTimeout(window.t);t=setTimeout(()=>document.title='滚到'+(scrollY>200),100)">
    <input ${box('name', 20)} oninput="document.title=this.value">
    <button ${box('out', 80)} onclick="document.title='点了'">点</button>
    <select ${box('one', 140)} onchange="document.title='选了'+this.value"><option>甲</option><optgroup label=组><option>乙</option><option disabled>丙</option></optgroup></select>
    <select ${box('none', 200)} onchange="document.title='不该'"><option disabled>空</option></select>
    <button ${box('ask', 260)} onclick="document.title='答'+prompt('名字？','甲')">问</button>
    <a ${box('link', 320)} href="/second" target=_blank>新窗口</a>
    <input ${box('file', 380)} type=file><a ${box('save', 440)} href="/file.zip" download>下载</a>`,
  '/keys': '<title>键</title><input id=i value=要剪的字 onfocus="this.select()" onkeydown="if(event.ctrlKey&&event.key===`x`)document.title=`剪了`" style="position:absolute;left:20px;top:20px;width:200px;height:40px">',
  '/menu': '<title>左上角</title><meta name=viewport content="width=device-width"><button onclick="document.title=`菜单开了`" style="position:absolute;left:0;top:20px;width:44px;height:44px">≡</button>',
  '/slow': '<title>慢</title><img src="/slow.png"><input style="position:absolute;left:20px;top:20px;width:200px;height:40px" autofocus>',
  '/both': `<title>边打边拖</title><textarea id=t autofocus style="position:absolute;left:20px;top:20px;width:400px;height:120px"></textarea><div style="position:absolute;left:0;top:200px;width:800px;height:300px" onmousedown="event.preventDefault();on=1" onmousemove="if(window.on)last=event.clientX" onmouseup="on=0;ups=(window.ups||0)+1;show()"></div>
    <script>const show=()=>document.title=[t.value,window.last,window.ups].join('/');t.oninput=show</script>`,
  '/second': '<title>第二页</title><p id=p style="font-size:30px">选中这句话</p><script>onclick=()=>{getSelection().selectAllChildren(p);document.title="选好"}</script>',
  '/code': `<title>授权码</title><body style="margin:0"><button ${box('b', 20)} onclick="navigator.clipboard.writeText('码-123')">复制</button>
    <button ${box('late', 80)} onclick="setTimeout(()=>navigator.clipboard.writeText('码-晚').then(()=>document.title='晚写了'),600)">晚</button>
    <p ${box('p', 140, 'margin:0;font:20px/40px monospace')}>4/0Ab-C_d</p><input ${box('i', 200)} oninput="document.title=this.value">`,
  '/next': `<title>两个框</title><body style="margin:0"><input ${box('one', 20)}><input ${box('two', 80)} oninput="document.title='贴错了'"><script>one.onfocus=()=>setTimeout(()=>{two.focus();document.title='挪走了'},1500)</script>`,
  // 像百度首页：没有手机视口声明（按 980 宽排，缩着显示），一载入就把焦点放进搜索框。
  '/news': { bare: `<!doctype html><meta charset=utf-8><title>新闻站</title><body style="margin:0;height:4000px;font-size:24px" onscroll="document.title='滚到'+Math.round(scrollY)">
    <input ${box('q', 20, 'width:600px')} autofocus oninput="document.title=this.value">
    <button ${box('b', 80)} ondblclick="document.title='双击'" onclick="document.title='点了'+event.detail">按钮</button>
    <button ${box('keep', 140)} onmousedown="event.preventDefault()" onclick="document.title='还在'+document.activeElement.id">不抢焦点</button>
    <a ${box('l1', 300)} href="/n1">第一条</a><a ${box('l2', 360)} href="/n2" target=_blank>第二条</a><a ${box('l3', 420)} href="#3" onclick="document.title+='三'">第三条</a><a ${box('l4', 480)} href="#4" onclick="document.title+='四'">第四条</a>
    <button ${box('deep', 1200)} onclick="document.title='点了下面'">下面</button><input ${box('low', 1340)} oninput="document.title='低'+this.value"><script>q.focus()</script>` },
  '/n1': '<title>新闻一</title>', '/n2': '<title>新闻二</title>',
};
let stage;
before(async () => { if (!skip) stage = await open({ pages: PAGES }); });
after(() => stage?.close());
// 标签页数是受控端说了才有的；遮罩在页面脚本跑起来之前就是隐藏的，不能当作连上。
const phone = async options => { const page = await stage.view(options); await page.until('连上', 'document.getElementById("count")?.textContent'); return page; };
// 第一张画面画出来之前不收点按；画布没画过时宽 300。
const loaded = async (page, path, title) => { await page.goto(path); await page.titled(title); await page.until('画出来', 'document.getElementById("picture").width !== 300'); await sleep(300); };

test('手机：打开网页、滑动、点输入框弹键盘、中文、离开收起', { skip }, async () => {
  const page = await phone(), typing = '!!document.querySelector(".typing")';
  await loaded(page, '/', '首页');
  assert.equal(await page.run('document.getElementById("where").textContent'), new URL(stage.base).host);
  await page.inPage(60, 40);
  await page.until('键盘弹起', typing);
  await page.compose(['ni', 'nihao'], '你好');
  await page.titled('你好');
  await page.press('[data-latch=shift]');
  await page.press('[data-key=ArrowLeft]');
  await page.key('Backspace', { code: '', keyCode: 8 });
  await page.titled('你');
  await page.inPage(60, 100);
  await page.titled('点了');
  await page.until('键盘收起', `!${typing}`);
  await page.ask('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y: 500 }] });
  for (let y = 480; y >= 100; y -= 20) { await page.ask('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 300, y }] }); await sleep(16); }
  await page.ask('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.titled('滚到true');
  await page.close();
});

test('网页里点「复制」，字到了本机剪贴板；很久没操作时来的不收', { skip }, async () => {
  for (const options of [{}, { platform: 'mac', width: 900, height: 700 }]) {
    const page = await phone(options);
    await loaded(page, '/code', '授权码');
    await page.inPage(60, 40);
    await page.until('复制到了', 'said.copied[0] === "码-123"');
    assert.equal(await page.run('document.getElementById("toast").textContent'), '已复制');
    await page.inPage(60, 100);
    await page.run('(() => { const { now } = Performance.prototype; performance.now = () => now.call(performance) + 20000; })()');
    await page.titled('晚写了');
    await sleep(300);
    assert.deepEqual(await page.run('said.copied'), ['码-123']);
    await page.close();
  }
});

test('手机长按：选中的字能复制，输入框能粘贴；键盘上方也有粘贴', { skip }, async () => {
  const page = await phone(), menu = '[...document.querySelectorAll(".menu button")].map(each => each.textContent).join()';
  await loaded(page, '/code', '授权码');
  const hold = async (x, y) => {
    const top = await page.run('document.getElementById("picture").getBoundingClientRect().y');
    await page.ask('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y + top }] });
    await page.until('菜单', '!!document.querySelector(".menu")');
    await page.ask('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(100);
  };
  await hold(60, 160);
  assert.equal(await page.run(menu), '复制');
  await page.press('复制');
  await page.until('复制到了', 'said.copied[0] === "4/0Ab-C_d"');
  await hold(60, 220);
  assert.equal(await page.run(menu), '粘贴');
  await page.press('.menu button');
  await page.titled('剪贴板里的字');
  // 点在字的后面。
  await page.inPage(200, 220);
  await page.until('键盘弹起', '!!document.querySelector(".typing")');
  await page.press('#paste');
  await page.titled('剪贴板里的字剪贴板里的字');
  assert.equal(await page.run('!!document.querySelector(".typing")'), true);
  await page.close();
});

test('等着读剪贴板时网页把焦点挪到另一个框：不贴过去，说一声', { skip }, async () => {
  const page = await phone();
  await loaded(page, '/next', '两个框');
  await page.run('window.paste = coda.paste; coda.paste = async () => { const text = await window.paste(); await new Promise(resolve => { window.allow = resolve; }); return text; }');
  await page.inPage(60, 40);
  await page.until('键盘弹起', '!!document.querySelector(".typing")');
  await page.press('#paste');
  await page.until('在等', '!!window.allow');
  await page.titled('挪走了');
  await page.run('allow()');
  await page.until('说了', 'document.getElementById("toast").textContent.includes("没有粘贴")');
  await sleep(200);
  await page.titled('挪走了');
  await page.close();
});

test('等着读剪贴板时浏览器没了又重开：不贴进新的那个，说一声', { skip }, async () => {
  const page = await phone();
  await loaded(page, '/code', '授权码');
  await page.run('window.paste = coda.paste; coda.paste = async () => { const text = await window.paste(); await new Promise(resolve => { window.allow = resolve; }); return text; }');
  await page.inPage(60, 220);
  await page.until('键盘弹起', '!!document.querySelector(".typing")');
  await page.press('#paste');
  await page.until('在等', '!!window.allow');
  stage.kill();
  await page.until('意外退出', 'document.getElementById("over").textContent.includes("浏览器意外退出了")');
  await page.press('重新打开');
  await page.titled('授权码', 10_000);
  await page.until('重新连上', 'document.getElementById("over").hidden');
  await sleep(500);
  await page.inPage(60, 220);
  await page.until('键盘又弹起', '!!document.querySelector(".typing")');
  await page.run('allow()');
  await page.until('说了', 'document.getElementById("toast").textContent.includes("没有粘贴")');
  await sleep(300);
  await page.titled('授权码');
  await page.close();
});

// 自动聚焦、没有手机视口声明的网页；网页坐标缩着显示。
const news = async options => {
  const page = await phone(options), k = await page.run('innerWidth') / 980, up = '!!document.querySelector(".typing")';
  await loaded(page, '/news', '新闻站');
  // 底栏翻动、要求改视口，都记下来。
  await page.run(`(() => { window.flips = 0; window.turns = 0; new MutationObserver(() => flips++).observe(document.getElementById('app'), { attributes: true, attributeFilter: ['class'] });
    const real = window.fetch; window.fetch = (url, options) => { if (String(options?.body).includes('"viewport"')) turns++; return real(url, options); }; })()`);
  return Object.assign(page, { up, tap: (x, y) => page.inPage(x * k, y * k), still: async () => assert.deepEqual(await page.run('[flips, turns]'), [0, 0]) });
};

test('网页自己抢了焦点：链接、新标签页的链接、按钮、空白处都一次生效，不弹键盘，底栏与视口不动', { skip }, async () => {
  for (const size of [{}, { width: 744, height: 900 }]) {
    const page = await news(size);
    await page.tap(60, 100);
    await page.titled('点了1');
    await page.tap(700, 700);
    await sleep(600);
    await page.still();
    await page.tap(60, 380);
    await page.titled('新闻二');
    assert.equal(await page.run('document.getElementById("count").textContent'), '2');
    await page.press('#tabs');
    await page.press('关闭「新闻二」');
    await page.titled('点了1');
    await page.run('document.getElementById("tabs").click()');
    await sleep(300);
    await page.tap(60, 320);
    await page.titled('新闻一');
    await page.still();
    await page.close();
  }
});

test('连着点两个链接都算；快速双击算双击；电脑版网页滑动跟手', { skip }, async () => {
  const page = await news();
  await page.tap(60, 440);
  await page.tap(60, 500);
  await page.titled('新闻站三四');
  await page.tap(60, 100);
  await page.tap(60, 100);
  await page.titled('双击');
  await page.ask('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y: 500 }] });
  for (let y = 490; y >= 300; y -= 10) { await page.ask('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 300, y }] }); await sleep(16); }
  await sleep(200);
  await page.ask('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  // 手指走了 200，网页缩着，滚的是 200 ÷ 0.41。
  await page.until('滚了', '/滚到(4[3-9]|5)\\d+/.test(document.getElementById("picture").ariaLabel)');
  await page.still();
  await page.close();
});

test('点到输入框才弹键盘，本来就有焦点的也弹；开着时点别处照样送到，焦点真的离开才收', { skip }, async () => {
  const page = await news(), changes = () => page.run('flips');
  await page.tap(300, 40);
  await page.until('键盘弹起', page.up);
  await page.compose(['ni', 'nihao'], '你好');
  await page.titled('你好');
  await page.tap(60, 160);
  await page.titled('还在q');
  await sleep(500);
  assert.equal(await changes(), 1);
  await page.tap(60, 100);
  await page.titled('点了1');
  await page.until('键盘收起', `!(${page.up})`);
  assert.equal(await changes(), 2);
  // 再点开，直接点链接。
  await page.tap(300, 40);
  await page.until('键盘弹起', page.up);
  await page.tap(60, 320);
  await page.titled('新闻一');
  await page.until('键盘收起', `!(${page.up})`);
  assert.equal(await page.run('turns'), 0);
  await page.close();
});

test('靠下的输入框：画面上移让它露出来，网页不重排；点到的是看见的地方；拖画面能看到被盖住的', { skip }, async () => {
  const page = await news(), top = () => page.run('document.getElementById("picture").getBoundingClientRect().top');
  await page.tap(60, 1240);
  await page.titled('点了下面');
  await page.tap(60, 1360);
  await page.until('键盘弹起', page.up);
  await page.until('露出来', `(() => { const y = document.getElementById('picture').getBoundingClientRect().top + 1380 * innerWidth / 980; return y <= document.getElementById('keys').getBoundingClientRect().top && y > 0; })()`);
  await page.ask('Input.insertText', { text: 'a' });
  await page.titled('低a');
  await page.tap(60, 1240);
  await page.titled('点了下面');
  await page.until('键盘收起', `!(${page.up})`);
  assert.equal(await top(), 0);
  await page.tap(60, 1360);
  await page.until('露出来', 'document.getElementById("picture").getBoundingClientRect().top < -100');
  await page.ask('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y: 50 }] });
  for (let y = 70; y <= 350; y += 20) { await page.ask('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 300, y }] }); await sleep(16); }
  await page.ask('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.equal(await top(), 0);
  assert.equal(await page.run(page.up), true);
  await page.titled('点了下面');
  // 旋转是真的换了大小。
  assert.equal(await page.run('turns'), 0);
  await page.size(740, 402);
  await page.until('改了视口', 'turns === 1 && document.getElementById("picture").getBoundingClientRect().width === 740');
  await page.close();
});

test('系统没给键盘、外接键盘：地址栏和键盘按钮都在，键盘按钮能再要一次', { skip }, async () => {
  const page = await news(), there = id => page.run(`(() => { const r = document.getElementById('${id}').getBoundingClientRect(), app = document.getElementById('app').getBoundingClientRect(); return r.height > 0 && r.bottom <= app.bottom && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button')?.id === '${id}'; })()`);
  for (const height of [0, 60]) {
    await page.run(`window.keyboard = ${height}`);
    await page.tap(300, 40);
    await page.until('在等着打字', 'document.activeElement.id === "ime" && document.getElementById("ime").inputMode !== "none"');
    await sleep(300);
    assert.deepEqual([await page.run(page.up), await there('where'), await there('keyboard')], [false, true, true]);
    await page.ask('Input.insertText', { text: 'k' });
    await page.titled(height ? 'kk' : 'k');
    await page.tap(700, 700);
    await sleep(400);
  }
  await page.run('window.keyboard = 0');
  await page.press('#keyboard');
  await sleep(200);
  await page.run('window.keyboard = 336');
  await page.press('#keyboard');
  await page.until('键盘弹起', page.up);
  await page.close();
});

test('下拉框、弹窗、新窗口、选文件、下载', { skip }, async () => {
  const page = await phone(), sheet = '(document.querySelector(".sheet, .alert")?.textContent ?? "")', toast = text => page.until(`提示「${text}」`, `!document.getElementById("toast").hidden && document.getElementById("toast").textContent === ${JSON.stringify(text)}`);
  await loaded(page, '/', '首页');
  await page.inPage(60, 160);
  await page.until('选项', `${sheet}.includes('乙')`);
  assert.deepEqual(await page.run('[...document.querySelectorAll("[role=radio]")].map(e => [e.textContent, e.disabled, e.ariaChecked])'), [['甲', false, 'true'], ['乙', false, 'false'], ['丙', true, 'false']]);
  await page.press('乙');
  await page.titled('选了乙');
  await page.inPage(60, 220);
  await page.until('没有可选的', `${sheet}.includes('没有可以选的')`);
  await page.press('关闭');
  await page.until('关了', `!${sheet}`);
  await page.inPage(60, 280);
  await page.until('弹窗', `${sheet}.includes('名字？')`);
  await page.run('document.querySelector(".alert input").value = "乙"');
  await page.until('键盘升起', 'document.documentElement.style.getPropertyValue("--coda-visible-height")');
  await page.press('好');
  await page.titled('答乙');
  await page.until('键盘落下', 'document.documentElement.style.getPropertyValue("--coda-visible-height") === innerHeight + "px"');
  await page.inPage(60, 400);
  await toast('暂不支持选择文件');
  await page.inPage(60, 460);
  await toast('暂不支持下载');
  await page.inPage(60, 340);
  await page.titled('第二页');
  assert.equal(await page.run('document.getElementById("count").textContent'), '2');
  await page.press('#tabs');
  await page.press('关闭「第二页」');
  await page.titled('答乙');
  await page.close();
});

test('断线自己重连，网页还在，头一张画面解不开也接着画；被接管停下，点了才拿回来', { skip }, async () => {
  const page = await phone({ as: '我的 iPhone' });
  await loaded(page, '/second', '第二页');
  stage.offline = true;
  await page.until('正在重连', 'document.getElementById("over").textContent.includes("正在重新连接")');
  await sleep(700);
  await page.run(`(() => { const decode = createImageBitmap; window.decoded = -1; window.createImageBitmap = async blob => { if (!++window.decoded) throw new Error("坏图"); return decode(blob); };
    const { prototype } = CanvasRenderingContext2D, { drawImage } = prototype; window.painted = false; prototype.drawImage = function (...given) { drawImage.apply(this, given); window.painted = true; }; })()`);
  stage.offline = false;
  await page.run('dispatchEvent(new Event("online"))');
  await page.until('重新连上', 'document.getElementById("over").hidden');
  await page.titled('第二页');
  // 新的连接画出过一张，才收点按。
  await page.until('画出下一张', 'window.painted');
  await page.inPage(100, 100);
  await page.titled('选好');
  const other = await phone({ platform: 'mac', as: 'Mac', width: 900, height: 600 });
  await page.until('被接管', 'document.getElementById("over").textContent.includes("已被「Mac」接管")');
  await sleep(800);
  assert.equal(await other.over(), '');
  await page.press('重新连接');
  await page.until('拿回来', 'document.getElementById("over").hidden');
  await other.until('那边停下', 'document.getElementById("over").textContent.includes("已被「我的 iPhone」接管")');
  stage.kill();
  await page.until('意外退出', 'document.getElementById("over").textContent.includes("浏览器意外退出了")');
  await page.press('重新打开');
  await page.titled('第二页', 10_000);
  await other.close();
  await page.close();
});

test('Mac：打字、复制所选、右键菜单、快捷键、工具栏、改窗口大小', { skip }, async () => {
  const page = await phone({ platform: 'mac', width: 1000, height: 700 }), META = 4;
  await loaded(page, '/', '首页');
  await page.inPage(60, 40);
  await sleep(200);
  await page.key('a', { text: 'a' });
  await page.compose(['zhong'], '中');
  await page.titled('a中');
  await page.run(`(() => { const data = new DataTransfer(); data.setData('text/plain', '贴'); document.getElementById('ime').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true })); })()`);
  await page.titled('a中贴');
  await page.key('t', { modifiers: META });
  await page.until('在改网址', 'document.activeElement.id === "url"');
  await page.until('两个标签', 'said.toolbar.find(each => each.id === "tabs").label === "标签页（2）"');
  await page.run(`(() => { document.getElementById('url').value = '${stage.base}/second'; document.getElementById('address').requestSubmit(); })()`);
  await page.titled('第二页');
  await sleep(300);
  await page.inPage(60, 60);
  await page.titled('选好');
  await page.key('c', { modifiers: META });
  await page.until('复制到了', 'said.copied[0] === "选中这句话"');
  const [x, y] = [200, 200];
  for (const type of ['mousePressed', 'mouseReleased']) await page.ask('Input.dispatchMouseEvent', { type, x, y, button: 'right', buttons: 2, clickCount: 1 });
  assert.deepEqual(await page.run('[...document.querySelectorAll(".menu button")].map(e => e.textContent)'), ['返回', '重新载入', '复制所选文字', '粘贴']);
  await page.until('能复制', '!document.querySelectorAll(".menu button")[2].disabled');
  await page.press('复制所选文字');
  await page.until('又复制了', 'said.copied.length === 2');
  await page.key('w', { modifiers: META });
  await page.titled('a中贴');
  for (let width = 990; width >= 800; width -= 10) { await page.size(width, 700); await sleep(16); }
  await page.until('画面跟着变', 'document.getElementById("picture").getBoundingClientRect().width === 800');
  await page.run('emit("toolbar", { id: "more" })');
  await page.press('关闭浏览器');
  await page.until('关了', 'document.getElementById("over").textContent.includes("浏览器已关闭")', 10_000);
  await page.close();
});

test('快速打一长串字，同时拖动：一个字不差，起落都在', { skip }, async () => {
  const page = await phone({ platform: 'mac', width: 900, height: 600 });
  await loaded(page, '/both', '边打边拖');
  const words = Array.from({ length: 240 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('');
  await page.run(`(async () => {
    const stage = document.getElementById('stage'), ime = document.getElementById('ime'), top = stage.getBoundingClientRect().top;
    const mouse = (type, x) => document.getElementById('picture').dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 300 + top, button: 0, detail: 1 }));
    for (const [i, data] of [...${JSON.stringify(words)}].entries()) {
      if (i % 60 === 5) mouse('mousedown', 100 + i);
      ime.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data }));
      mouse('mousemove', 100 + i);
      if (i % 60 === 50) mouse('mouseup', 100 + i);
      await new Promise(resolve => setTimeout(resolve, 4));
    }
  })()`);
  await page.titled(`${words}/330/4`);
  await page.close();
});

test('加载中有进度条，加载完就没有；「更多」里的数字是量出来的，左下角是操作到画面', { skip }, async () => {
  for (const options of [{ platform: 'mac', width: 900, height: 700 }, {}]) {
    const page = await phone(options), bar = '!document.getElementById("loading").hidden';
    await page.goto('/slow');
    await page.until('进度条', bar);
    // 紧贴地址栏下面，看得见。
    assert.deepEqual(await page.run('(() => { const a = document.getElementById("address").getBoundingClientRect(), b = document.getElementById("loading").getBoundingClientRect(); return [b.height, b.width === a.width, b.top >= a.bottom && b.bottom - a.bottom < 6]; })()'), [2, true, true]);
    await page.titled('慢');
    await page.until('加载完', `!(${bar})`);
    await page.inPage(60, 40);
    for (const text of ['一', '二', '三']) { await sleep(150); await page.ask('Input.insertText', { text }); }
    await page.until('左下角', '/^\\d+ 毫秒$/.test(document.getElementById("delay").textContent) && !document.getElementById("latency").hidden');
    await page.run(options.platform ? 'emit("toolbar", { id: "more" })' : 'document.getElementById("more").click()');
    const rows = () => page.run('[...document.querySelectorAll(".speed > div")].map(each => [each.firstChild.textContent, each.lastChild.textContent])');
    const told = await until('都有数', async () => { const all = await rows(); return all.length === 6 && all.slice(0, 4).every(([, value]) => /^\d+ 毫秒$/.test(value)) && all; });
    assert.deepEqual(told.map(([name]) => name), ['操作到画面', '网络往返', '浏览器出图', '本机显示', '画面', '当前画质']);
    assert.match(told[4][1], /^每秒 \d+ 帧，/);
    await page.until('停稳了是全尺寸', '[...document.querySelectorAll(".speed small")].at(-1).textContent === "85，全尺寸"');
    await page.close();
  }
});

// 让视图的一类请求照 `how` 走：'fail' 发不出去，'wait' 等到 `window.pass()`；null 照常。
const meddle = (page, find, how) => page.run(`(() => { window.real ??= window.fetch; const held = new Promise(resolve => { window.pass = resolve; });
  window.fetch = ${how === null ? 'real' : `async (url, options) => { if ((url + (options?.body ?? '')).includes(${JSON.stringify(find)})) { ${how === 'fail' ? "throw new TypeError('断了')" : 'await held'}; } return real(url, options); }`}; })()`);

test('弹窗：答复没送到就留着，字还在，能再答；待答时标签页与更多不可用', { skip }, async () => {
  const page = await phone({ platform: 'mac', width: 900, height: 700 }), tool = id => page.run(`said.toolbar.find(each => each.id === "${id}").enabled`);
  await loaded(page, '/', '首页');
  await page.inPage(60, 280);
  await page.until('弹窗', '!!document.querySelector(".alert input")');
  assert.deepEqual([await tool('tabs'), await tool('more'), await tool('reload')], [false, false, true]);
  await page.run('emit("toolbar", { id: "more" })');
  await page.run('document.querySelector(".alert input").value = "乙"');
  await meddle(page, '"dialog"', 'fail');
  await page.press('好');
  await sleep(200);
  assert.equal(await page.run('document.querySelector(".alert input").value'), '乙');
  // 断线再连上，还是那个弹窗、那些字。
  stage.offline = true;
  await page.until('正在重连', 'document.getElementById("over").textContent.includes("正在重新连接")');
  stage.offline = false;
  await meddle(page, '', null);
  await page.until('重新连上', 'document.getElementById("over").hidden');
  assert.equal(await page.run('document.querySelector(".alert input").value'), '乙');
  await page.press('好');
  await page.titled('答乙');
  await page.until('撤了', '!document.querySelector(".alert")');
  assert.deepEqual([await tool('tabs'), await tool('more')], [true, true]);
  await page.close();
});

test('新标签页还没接上就交了网址：等它，落在新的那页；没开成就说，不落在原来那页', { skip }, async () => {
  const page = await phone({ platform: 'mac', width: 900, height: 700 });
  const submit = () => page.run(`(() => { document.getElementById('url').value = '${stage.base}/second'; document.getElementById('address').requestSubmit(); })()`);
  await loaded(page, '/keys', '键');
  await meddle(page, 'new-tab', 'fail');
  await page.key('t', { modifiers: 4 });
  await submit();
  await page.until('说了', 'document.getElementById("toast").textContent.includes("新标签页没有打开")');
  await sleep(300);
  await page.titled('键');
  await meddle(page, 'new-tab', 'wait');
  await page.key('t', { modifiers: 4 });
  await submit();
  await sleep(400);
  await page.titled('键');
  await page.run('pass()');
  await page.titled('第二页');
  // 另连一次，看各标签页真正的网址。
  const { tabs, active } = await stage.service('/connect', { viewport: { width: 400, height: 600, dpr: 2, mobile: false } });
  assert.equal(tabs.find(tab => tab.id === active).url, `${stage.base}/second`);
  assert.ok(tabs.some(tab => tab.url === `${stage.base}/keys`));
  await page.close();
});

test('⌘X：写进本机剪贴板了才剪', { skip }, async () => {
  const page = await phone({ platform: 'mac', width: 900, height: 700 });
  await loaded(page, '/keys', '键');
  await page.inPage(60, 40);
  await sleep(300);
  await page.run('window.copy = coda.copy; coda.copy = async () => { throw new Error("写不进去"); }');
  await page.key('x', { modifiers: 4 });
  await page.until('说了', 'document.getElementById("toast").textContent === "写不进去"');
  await sleep(300);
  await page.titled('键');
  await page.run('coda.copy = window.copy');
  await page.key('x', { modifiers: 4 });
  await page.titled('剪了');
  // 远端剪下来的也会再送来一次，是同样的字。
  assert.deepEqual([...new Set(await page.run('said.copied'))], ['要剪的字']);
  await page.close();
});

test('手机：左边缘的按钮点得到；切电脑版后，新画面出来之前不收点按', { skip }, async () => {
  const page = await phone(), sent = () => page.run('window.touches');
  await loaded(page, '/menu', '左上角');
  await page.inPage(8, 42);
  await page.titled('菜单开了');
  await page.run(`(() => { const real = window.fetch; window.touches = 0; window.fetch = (url, options) => { if (String(options?.body).includes('"touch"')) touches++; return real(url, options); };
    const decode = window.createImageBitmap; const held = new Promise(resolve => { window.show = resolve; }); window.createImageBitmap = async (...given) => { await held; return decode(...given); }; })()`);
  await page.press('#more');
  await page.press('电脑版网页');
  await page.run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await sleep(600);
  await page.inPage(100, 300);
  await sleep(200);
  assert.equal(await sent(), 0);
  await page.run('show()');
  await page.until('新画面', 'document.getElementById("picture").width === 2560');
  await page.inPage(100, 300);
  await until('收了', sent);
  await page.press('#more');
  await page.press('电脑版网页');
  await page.until('换回来', 'document.getElementById("picture").width === 804');
  await page.close();
});

test('断线时别人接管了：自动重连停下说是谁，不踢对方', { skip }, async () => {
  const page = await phone({ as: '我的 iPhone' });
  await meddle(page, '/connect', 'fail');
  stage.offline = true;
  await page.until('正在重连', 'document.getElementById("over").textContent.includes("正在重新连接")');
  stage.offline = false;
  const other = await phone({ platform: 'mac', as: 'Mac', width: 900, height: 600 });
  await meddle(page, '', null);
  await page.run('dispatchEvent(new Event("online"))');
  await page.until('说是谁', 'document.getElementById("over").textContent.includes("已被「Mac」接管")');
  await sleep(500);
  assert.equal(await other.over(), '');
  await page.press('重新连接');
  await page.until('拿回来', 'document.getElementById("over").hidden');
  await other.close();
  await page.close();
});

test('页面一开始是隐藏的：头一次看得见算用户打开，可以接管；以后回来才是自动重连', { skip }, async () => {
  const page = await phone({ as: '我的 iPhone' }), show = on => page.run(`window.hide = ${!on}; document.dispatchEvent(new Event('visibilitychange'))`);
  await page.ask('Page.enable');
  await page.ask('Page.addScriptToEvaluateOnNewDocument', { source: 'window.hide = true; Object.defineProperty(document, "hidden", { get: () => window.hide });' });
  await page.ask('Page.reload');
  await page.until('重新载入', 'window.hide === true && document.readyState === "complete"');
  const other = await phone({ platform: 'mac', as: 'Mac', width: 900, height: 600 });
  await show(true);
  await other.until('被接管', 'document.getElementById("over").textContent.includes("已被「我的 iPhone」接管")');
  await page.until('连上', "document.querySelector('#where[aria-label]:enabled') !== null");
  await show(false);
  await other.press('重新连接');
  await other.until('拿回去', 'document.getElementById("over").hidden');
  await show(true);
  await page.until('说是谁', 'document.getElementById("over").textContent.includes("已被「Mac」接管")');
  assert.equal(await other.over(), '');
  await other.close();
  await page.close();
});

test('画面流一直开不了：几秒后盖住旧画面写明原因，点「重试」恢复', { skip }, async t => {
  const send = Cdp.prototype.send;
  let refusing = false;
  t.mock.method(Cdp.prototype, 'send', function (method, ...rest) {
    return refusing && method === 'Page.startScreencast' ? Promise.reject(new Error(`${method}：Not attached to an active page`)) : send.call(this, method, ...rest);
  });
  refusing = true;
  const page = await phone();
  await page.until('写出原因', 'document.getElementById("over").textContent.includes("画面没出来")', 9000);
  assert.match(await page.over(), /^画面没出来浏览器一直没开始传画面（.*Not attached to an active page）重试$/);
  refusing = false;
  await page.press('重试');
  await page.until('恢复', 'document.getElementById("over").hidden');
  await loaded(page, '/', '首页');
  assert.equal(await page.over(), '');
  await page.close();
});

// 受控端换成假的：页面的每次请求都从 `answers` 拿回答，'POST /connect' 这样写；没写的不应答。
const COMMAND = `sudo sh -c 'export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1; apt-get update && apt-get install -y curl && d=$(mktemp -d) && curl -fLo $d/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && apt-get install -y $d/chrome.deb; rm -rf "$d"; apt-get install -y fonts-noto-cjk'`;
const without = async (install, { message = '这台机器没有装 Chrome 或 Chromium', ...options } = {}) => {
  const page = await stage.view({ ...options, before: `window.asked = []; window.answers = ${JSON.stringify({ 'POST /connect': [503, { error: { code: 'browser_unavailable', message }, install }] })};
    window.fetch = async (url, { method = 'GET' } = {}) => { const what = method + ' /' + url.split('/').at(-1).split('?')[0]; asked.push(what); const [status, body] = answers[what] ?? await new Promise(() => {}); return Response.json(body, { status }); };` });
  await page.until('说明', 'document.querySelector("#over button, #over progress")');
  return page;
};
const buttons = page => page.run('[...document.querySelectorAll("#over button")].map(each => each.textContent)');
const says = page => page.run('[...document.querySelectorAll("#over b, #over p")].map(each => each.textContent)');
const TITLE = 'dickda1 上没有可用的浏览器';

test('没有浏览器：能装的点「安装浏览器」，下载时看得到百分比，装好自动去连；没装成能再试', { skip }, async () => {
  const page = await without({ state: 'ready', name: 'Google Chrome', size: 1000 });
  assert.deepEqual([await says(page), await buttons(page)], [[TITLE, '会装上 Google Chrome，没有中文字体的话也一起装，大约占用 1 GB 空间。'], ['安装浏览器', '重试']]);
  await page.run('answers["POST /install"] = answers["GET /install"] = [200, { state: "running", step: "download", percent: 42 }]; 0');
  await page.press('安装浏览器');
  await page.until('百分比', 'document.getElementById("over").textContent.includes("正在下载 42%") && document.querySelector("#over progress").value === 42');
  await page.run('answers["GET /install"] = [200, { state: "failed", reason: "没有下载完" }]; 0');
  await page.until('没装成', 'document.getElementById("over").textContent.includes("没有下载完")');
  assert.deepEqual(await buttons(page), ['重试安装']);
  await page.run('answers["GET /install"] = [200, { state: "done" }]; delete answers["POST /connect"]; asked.length = 0; 0');
  await page.press('重试安装');
  await page.until('自动去连', 'asked.at(-1) === "POST /connect"');
  await page.close();
});

test('没有浏览器又装不了：给命令，能复制，哪种屏幕都不横向撑开、按钮够得着；好友只有「重试」', { skip }, async () => {
  for (const size of [{}, { width: 874, height: 402 }, { platform: 'mac', width: 700, height: 420 }]) {
    const page = await without({ state: 'blocked', reason: '没有权限', command: COMMAND }, size);
    assert.deepEqual([await says(page), await buttons(page), await page.run('document.querySelector("#over pre").textContent')], [[TITLE, '没有权限'], ['重试', '复制'], COMMAND]);
    assert.equal(await page.run('(() => { const over = document.getElementById("over"); return over.scrollWidth <= over.clientWidth && [...over.querySelectorAll("*")].every(each => each.getBoundingClientRect().right <= innerWidth); })()'), true);
    await page.run('document.querySelector("#over .choices").scrollIntoView(); 0');
    await page.press('复制');
    await page.until('复制了', 'said.copied.length === 1');
    assert.deepEqual([await page.run('said.copied'), await buttons(page)], [[COMMAND], ['重试', '已复制']]);
    await page.close();
  }
  const page = await without(undefined, { message: '请对方先安装浏览器' });
  assert.deepEqual([await says(page), await buttons(page)], [[TITLE, '请对方先安装浏览器'], ['重试']]);
  await page.close();
});

test('告诉旁边会话的 Agent：动手之后停稳了才说；刚打开、改大小、挪鼠标、马上离开都不说', { skip }, async () => {
  const beside = async (options, session) => { const page = await phone(options); await page.run(`coda.context.session = ${JSON.stringify(session)}`); return page; };
  const calls = page => page.run('window.said.calls'), quiet = () => sleep(2600);
  const said = (session, title, path) => ({ record: { kind: 'coda/thread@1', id: session }, operation: 'tell', input: { text: `用户在远程浏览器里打开着「${title}」：${stage.base}${path}`, key: 'page' } });
  const first = await phone();
  await loaded(first, '/n1', '新闻一');
  await first.close();

  const page = await beside({}, 's-1');
  await page.titled('新闻一');
  await page.size(402, 600);
  await quiet();
  assert.deepEqual(await calls(page), []);
  await page.until('新视口画出来', '(() => { const [a, b] = ["stage", "picture"].map(id => document.getElementById(id).getBoundingClientRect()); return Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1; })()');
  await page.inPage(200, 200);
  await page.until('说了现在这一页', 'window.said.calls.length === 1');
  await loaded(page, '/n2', '新闻二');
  await page.until('说了新的一页', 'window.said.calls.length === 2');
  assert.deepEqual(await calls(page), [said('s-1', '新闻一', '/n1'), said('s-1', '新闻二', '/n2')]);
  await page.goto('/n1');
  await page.titled('新闻一');
  await page.run("emit('visibility', false)");
  await quiet();
  assert.equal((await calls(page)).length, 2);
  await page.close();

  const mac = await beside({ platform: 'mac', width: 900, height: 600 }, 's-2');
  await mac.titled('新闻一');
  await mac.until('画出来', 'document.getElementById("picture").width !== 300');
  const [x, y] = await mac.where('#picture');
  for (let step = 0; step < 3; step++) await mac.ask('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + step * 10, y });
  await quiet();
  assert.deepEqual(await calls(mac), []);
  await mac.at(x, y);
  await mac.until('说了', 'window.said.calls.length === 1');
  assert.deepEqual(await calls(mac), [said('s-2', '新闻一', '/n1')]);
  await mac.close();
});

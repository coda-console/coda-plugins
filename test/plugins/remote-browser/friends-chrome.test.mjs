// 给好友用，拿真 Chrome 验：资料互相看不到、换人时旧进程已经全退、三种状态下停止分享都收干净、界面上的话。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { friend } from '../../../plugins/remote-browser/lib/remote.mjs';
import { author, client, friendOf, LOCAL } from './fake.mjs';
import { open, skip, sleep, until } from './stage.mjs';
import { Cdp } from '../../../plugins/remote-browser/lib/cdp.mjs';

const A = friendOf('a'), B = friendOf('b');
// 登录：写一份 Cookie 与 localStorage；/me 把读到的写进标题。
const PAGES = {
  ...Object.fromEntries(['mine', 'aa'].map(name => [`/login-${name}`, `<script>document.cookie='who=${name};max-age=86400';localStorage.who='${name}';document.title='登录了'</script>`])),
  '/press': '<body style="margin:0"><button style="width:300px;height:300px" onclick="this.textContent=document.title=`按了${++window.times}`">按</button><script>times=0;document.title="没按"</script>',
  '/me': '<script>document.title=(document.cookie||"没有")+" "+(localStorage.who||"没有")</script>',
};
let stage;
before(async () => { if (!skip) stage = await open({ pages: PAGES }); });
after(() => stage?.close());

const connected = async caller => {
  const page = client(stage.remote, caller, { acks: true }), answer = await page.connect();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await page.view();
  return page;
};
const visit = async (page, path, title) => {
  await page.act({ action: 'goto', url: `${stage.base}${path}` });
  await until(`标题「${title}」`, () => page.events('page').at(-1)?.title === title);
};

test('两个人登录同一网站互相看不到；机主还是原来的资料目录；换人时旧进程已经全退', { skip }, async () => {
  const mine = await connected(LOCAL);
  await visit(mine, '/login-mine', '登录了');
  await visit(mine, '/me', 'who=mine mine');
  mine.leave();
  // 机主断开不满 1 分钟，好友要等；机主自己关了就让出来。
  assert.equal((await client(stage.remote, A).connect()).body.error.code, 'busy');
  await (await connected(LOCAL)).act({ action: 'close' });
  const page = await connected(A);
  await visit(page, '/me', '没有 没有');
  await visit(page, '/login-aa', '登录了');
  assert.equal((await client(stage.remote, B).connect()).body.error.code, 'busy');
  const back = await connected(LOCAL);
  assert.ok(page.ended);
  await visit(back, '/me', 'who=mine mine');
  await back.act({ action: 'close' });
  await visit(await connected(A), '/me', 'who=aa aa');
  assert.deepEqual(stage.leftovers, []);
  const { id } = friend(A);
  if (process.platform === 'darwin') assert.deepEqual(readdirSync(stage.dir).filter(name => name.startsWith('profile')).sort(), ['profile', `profile-${id}`]);
  for (const name of ['pages.json', `pages-${id}.json`]) assert.equal(statSync(join(stage.dir, name)).mode & 0o777, 0o600);
  assert.match(readFileSync(join(stage.dir, 'pages.json'), 'utf8'), /\/me/);
});

test('停止分享：连着的、断线留着的、启动到一半的，回答时进程都没了；马上再连还登录着', { skip }, async () => {
  const stop = async () => { await stage.ended(author('a')); assert.deepEqual(stage.processes(), []); };
  const page = await connected(A);
  await visit(page, '/login-aa', '登录了');
  await stop();
  await until('收到说明', () => page.events('exit')[0]?.reason === 'stopped' && page.ended);
  const left = await connected(A);
  await visit(left, '/me', 'who=aa aa');
  left.leave();
  assert.notDeepEqual(stage.processes(), []);
  await stop();
  const { promise, resolve } = Promise.withResolvers();
  stage.barrier = promise;
  const starting = client(stage.remote, A).connect();
  let stopping;
  try {
    await until('进程起来了', () => stage.processes().length);
    stopping = stop();
  } finally { resolve(); }
  await stopping;
  assert.equal((await starting).status, 403);
  await visit(await connected(A), '/me', 'who=aa aa');
  assert.deepEqual(stage.leftovers, []);
});

test('清除数据只动自己那份', { skip }, async () => {
  const mine = await connected(LOCAL);
  await visit(mine, '/login-mine', '登录了');
  await mine.act({ action: 'close' });
  const page = await connected(A);
  await visit(page, '/login-aa', '登录了');
  await page.act({ action: 'clear' });
  assert.deepEqual([stage.processes(), existsSync(join(stage.dir, `profile-${friend(A).id}`))], [[], false]);
  await visit(await connected(A), '/me', '没有 没有');
  await visit(await connected(LOCAL), '/me', 'who=mine mine');
  await stage.service('/connect', { viewport: { width: 300, height: 300, dpr: 1, mobile: false } }).then(({ session }) => stage.service(`/act?session=${session}`, { action: 'close' }));
});

test('界面：好友操作后画面跟着变、量得出快慢；画面流开不了能重试；被机主接过去、有人在用、停止分享，各有说明，不自己重连', { skip }, async t => {
  const says = (page, text) => page.until(text, `!document.getElementById('over').hidden && document.getElementById('over').textContent.includes(${JSON.stringify(text)})`, 10_000);
  const live = page => page.until('连上', "document.querySelector('#where[aria-label]:enabled') !== null", 15_000);
  const send = Cdp.prototype.send;
  let refusing = true;
  t.mock.method(Cdp.prototype, 'send', function (method, ...rest) {
    return refusing && method === 'Page.startScreencast' ? Promise.reject(new Error(`${method}：Not attached to an active page`)) : send.call(this, method, ...rest);
  });
  const theirs = await stage.view({ as: 'friend-a' });
  await says(theirs, '画面没出来');
  refusing = false;
  await theirs.press('重试');
  await theirs.until('恢复', 'document.getElementById("over").hidden');
  await live(theirs);
  await theirs.goto('/press');
  await theirs.titled('没按');
  const drawn = () => theirs.run('document.getElementById("picture").toDataURL()');
  for (let i = 1; i <= 3; i++) {
    await theirs.mark();
    const before = await drawn();
    await theirs.inPage(100, 100);
    await theirs.titled(`按了${i}`);
    await until(`第 ${i} 次点击后画面变了`, async () => await drawn() !== before, undefined, theirs.tells);
  }
  // 要有画面带回的输入序号才量得出。
  await theirs.until('操作到画面', '/^\\d+ 毫秒$/.test(document.getElementById("delay").textContent) && !document.getElementById("latency").hidden');
  const mine = await stage.view({ platform: 'mac', as: 'Mac', width: 900, height: 600 });
  await says(theirs, '机主正在使用');
  await live(mine);
  await sleep(1500);
  assert.equal(await mine.over(), '');
  await theirs.press('再试一次');
  await says(theirs, '有人正在用');
  await stage.service('/connect', { viewport: { width: 300, height: 300, dpr: 1, mobile: false } }).then(({ session }) => stage.service(`/act?session=${session}`, { action: 'close' }));
  await theirs.press('再试一次');
  await live(theirs);
  stage.stopped.add('a');
  await stage.ended(author('a'));
  await says(theirs, '对方已停止分享');
  await sleep(1500);
  assert.deepEqual([await theirs.over(), stage.processes()], ['对方已停止分享要接着用，请对方再分享一次。', []]);
  await theirs.close();
  await mine.close();
});

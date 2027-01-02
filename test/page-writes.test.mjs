// 插件页面不走协议操作的写动作只许减少：三种通道各认得出新动作，认不出的写法判红，名单要和源码对得上，也不能比目标分支多。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { check, LIST } from '../scripts/page-writes.mjs';
import { scanPlugins } from '../scripts/lib/page-writes.mjs';
import { gitRepo } from './helpers/git-repo.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MAIN = `export async function activate(coda) {
  const actions = { 'things.list': () => [], 'things.drop': id => id };
  for (const [name, run] of Object.entries(actions)) coda.self.handle(name, run);
  coda.views.register('page', { open(view) {
    view.onMessage(async message => {
      const { type: name, rid, ...input } = message ?? {};
      if (!Object.hasOwn(actions, name)) return;
      view.postMessage({ rid, value: await actions[name](input) });
    });
  } });
  await coda.serve('admin', async request => {
    const route = \`\${request.method} \${new URL(request.url).pathname}\`;
    if (route === 'GET /items') return Response.json([]);
    if (route === 'POST /act') return act(await request.json().then(body => body));
    if (route === 'POST /items') return Response.json({});
    return new Response(null, { status: 404 });
  });
}
const act = body => Response.json({});
`;
const PAGE = `const coda = window.coda;
const ask = (type, input) => coda.postMessage({ type, ...input });
ask('things.list'); ask('things.drop');
fetch('coda-view://service/admin/items', { method: 'POST' });
coda.copy('x'); coda.removeFriendNode({});
`;
const BASE = {
  'plugins/demo/package.json': { name: 'demo', version: '1.0.0', contributes: { views: [{ id: 'page', entry: 'view/index.html' }] } },
  'plugins/demo/main.mjs': MAIN,
  'plugins/demo/view/index.html': '<!doctype html><script type="module" src="app.mjs"></script>\n',
  'plugins/demo/view/app.mjs': PAGE,
  [LIST]: `[冻结]
demo | things.drop | 删东西
demo | POST admin/items | 新建
demo | POST admin/items | 改名
demo | POST admin/act | 操作
demo | coda.removeFriendNode | 删节点
[不算]
demo | things.list | 只读
* | coda.copy + coda.query | 只读
[认不出]
`,
};
const swap = (text, from, to) => { assert.ok(text.includes(from), from); return text.replace(from, () => to); };
const main = (from, to) => ({ 'plugins/demo/main.mjs': swap(MAIN, from, to) });
const page = more => ({ 'plugins/demo/view/app.mjs': PAGE + more });
const list = (from, to) => ({ [LIST]: swap(BASE[LIST], from, to) });
function scan(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'page-writes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof text === 'string' ? text : JSON.stringify(text));
  }
  return scanPlugins(dir);
}
// 在基线上改一次，和基线的名单比。
function run(t, changes = {}) {
  const files = { ...BASE, ...changes };
  return check(scan(t, files), files[LIST], BASE[LIST]);
}
const red = (t, changes, pattern) => {
  const { problems } = run(t, changes);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], pattern);
};
const green = (t, changes) => { const result = run(t, changes); assert.deepEqual(result.problems, []); return result; };

test('基线放行；读的路由、走协议的调用和页面自己的动作不用列', t => {
  const { total, perPlugin } = green(t);
  assert.equal(total, 5);
  assert.deepEqual([...perPlugin], [['demo', 5]]);
  green(t, page("coda.call({ kind: 'x/y@1', id: '1' }, 'drop', {}); coda.query({ kind: 'x/y@1', id: '1' }, 'list');\n"));
});

test('页面消息：动作表里多一个名字判红，同时登记成 coda.self.handle 的只算一条', t => {
  red(t, main("'things.drop': id => id", "'things.drop': id => id, 'things.wipe': () => 1"), /plugins\/demo\/main\.mjs：页面多了一个不走协议操作的动作「things\.wipe」/);
  // 表由别处拼起来的也认：展开、名单.map、另一个文件里的函数。
  red(t, { ...main('const actions = { ', "const NAMES = ['things.a'];\n  const actions = { ...Object.fromEntries(NAMES.map(name => [name, () => 1])), "), }, /「things\.a」/);
  red(t, { ...main('const actions = { ', 'const actions = { ...more(coda), '), 'plugins/demo/main.mjs': `import { more } from './lib/more.mjs';\n${swap(MAIN, 'const actions = { ', 'const actions = { ...more(coda), ')}`,
    'plugins/demo/lib/more.mjs': "export function more(coda) {\n  return { async 'things.b'() {} };\n}\n" }, /「things\.b」/);
});

test('页面消息：逐个比较、switch 分派的名字都认', t => {
  const handler = body => main(MAIN.slice(MAIN.indexOf('view.onMessage('), MAIN.indexOf('  } });')), `view.onMessage(message => { ${body} actions[message.type]?.(message); });\n`);
  red(t, handler("if (message?.type === 'things.c') return;"), /「things\.c」/);
  red(t, handler("switch (message.type) { case 'things.d': actions['things.drop'](); break; default: return; }"), /「things\.d」/);
});

test('插件服务：多一条写路由判红，读的不算；按请求体再分派的按子动作认', t => {
  red(t, main("if (route === 'POST /items')", "if (route === 'DELETE /items') return Response.json({});\n    if (route === 'POST /items')"), /「DELETE admin\/items」/);
  green(t, main("if (route === 'GET /items')", "if (['GET /items', 'HEAD /items'].includes(route))"));
  // 没有页面的插件也扫。
  red(t, { 'plugins/other/package.json': { name: 'other', version: '1.0.0', contributes: {} },
    'plugins/other/main.mjs': "const ROUTES = { '/wipe': ['GET', 'POST'] };\nexport const activate = coda => coda.serve('other', request => {\n  const methods = ROUTES[new URL(request.url).pathname];\n  if (!methods?.includes(request.method)) return new Response(null, { status: 405 });\n  return Response.json({});\n});\n" }, /plugins\/other\/main\.mjs：.*「POST other\/wipe」/);
  const acting = { ...main('await request.json().then(body => body)', 'await bodyOf(request)'), [LIST]: swap(BASE[LIST], 'demo | POST admin/act | 操作\n', 'demo | POST admin/act#clear | 清掉\n') };
  acting['plugins/demo/main.mjs'] = acting['plugins/demo/main.mjs'].replace('const act = body => Response.json({});', `async function bodyOf(request) { let text = ''; for await (const one of request.body) text += one; return JSON.parse(text); }
const act = body => { switch (body.action) { case 'clear': return Response.json({}); case 'wipe': return Response.json({}); default: throw new Error('不认识'); } };`);
  const { problems } = run(t, acting);
  assert.match(problems.join('\n'), /「POST admin\/act#wipe」/);
});

test('客户端的桥：新用一个成员判红，不论怎么取', t => {
  red(t, page('coda.inviteFriend({});\n'), /plugins\/demo\/view\/app\.mjs：.*「coda\.inviteFriend」/);
  red(t, page("window.coda?.['somethingNew']();\n"), /「coda\.somethingNew」/);
  red(t, page('const { sealFriendInvite } = window.coda;\n'), /「coda\.sealFriendInvite」/);
  red(t, { 'plugins/demo/view/index.html': `${BASE['plugins/demo/view/index.html']}<button onclick="coda.inviteFriend()">邀请</button>\n` }, /「coda\.inviteFriend」/);
  // 页面直接问 coda.self 的，按动作名算。
  red(t, page("coda.self('things.secret', {});\n"), /「things\.secret」/);
  green(t, page("coda.self('things.list', {});\n"));
});

test('认不出的写法判红，不略过', t => {
  const cases = [
    [main("'things.drop': id => id", "'things.drop': id => id, [coda.plugin.id + '.x']: () => 1"), /动作表里的名字是算出来的/],
    [main("'things.drop': id => id }", "'things.drop': id => id, ...coda.extra }"), /动作表认不出/],
    [main("for (const [name, run]", "actions[coda.plugin.id] = () => 1;\n  for (const [name, run]"), /动作表建好以后又改了/],
    [main("if (!Object.hasOwn(actions, name)) return;", "if (!Object.hasOwn(actions, name)) return coda.later(message);"), /整条消息交给了认不出的地方/],
    [main("if (!Object.hasOwn(actions, name)) return;", "if (message.kind === 'wipe') coda.wipe();\n      if (!Object.hasOwn(actions, name)) return;"), /按动作名以外的字段分派/],
    [main("if (!Object.hasOwn(actions, name)) return;", "coda.wipe();\n      if (!Object.hasOwn(actions, name)) return;"), /没看动作名就做事/],
    [main("coda.serve('admin'", 'coda.serve(coda.plugin.id'), /服务名是算出来的/],
    [main("if (route === 'GET /items')", "if (route.startsWith('POST /many/')) return Response.json({});\n    if (route === 'GET /items')"), /路由的判断认不出/],
    [main("if (route === 'GET /items')", "if (request.method === 'DELETE') return Response.json({});\n    if (route === 'GET /items')"), /认不出是哪条路由/],
    [main("const act =", "export const later = (host, run) => host.serve('later', run);\nconst act ="), /服务的处理函数认不出/],
    [main("const act =", "export const later = ({ serve }) => serve;\nconst act ="), /把宿主的方法拆出来单独用/],
    [page('const api = window.coda;\n'), /把 window\.coda 换了名字/],
    [page('coda[location.hash]();\n'), /取 window\.coda 的哪个成员是算出来的/],
    [page('coda.self(location.hash);\n'), /coda\.self 的动作名认不出/],
    [page("fetch(location.hash, { method: 'POST' });\n"), /请求的地址认不出/],
    [page("fetch('coda-view://record/x/y/streams/z', { method: 'POST' });\n"), /往自己的服务以外的地址写/],
    [page('const send = fetch;\n'), /把 fetch 拿去别处用/],
    [page("new XMLHttpRequest().open('POST', 'coda-view://service/admin/items');\n"), /只认 fetch/],
  ];
  for (const [changes, pattern] of cases) {
    const { problems } = run(t, changes);
    assert.match(problems.join('\n'), pattern, JSON.stringify(changes));
  }
});

test('认不出的存量逐处写明才放行，数量只许减少', t => {
  const more = page('fetch(location.hash);\n'), line = 'demo | view/app.mjs | fetch(location.hash) | 理由\n';
  const scanned = scan(t, { ...BASE, ...more }), text = BASE[LIST] + line;
  assert.match(check(scanned, BASE[LIST], BASE[LIST]).problems.join(), /请求的地址认不出/);
  assert.deepEqual(check(scanned, text, text).problems, []);
  assert.match(check(scanned, text, BASE[LIST]).problems.join(), /\[认不出\] 比目标分支多/);
  assert.match(run(t, { [LIST]: text }).problems.join(), /源码里已经没有这处了/);
});

test('名单比目标分支多一条判红，同一个动作多分一行也算', t => {
  red(t, { ...main("'things.drop': id => id", "'things.drop': id => id, 'things.wipe': () => 1"), ...list('demo | things.drop | 删东西\n', 'demo | things.drop | 删东西\ndemo | things.wipe | 全删\n') }, /things\.wipe：\[冻结\] 里有 1 条，目标分支上是 0 条/);
  red(t, list('demo | POST admin/items | 改名\n', 'demo | POST admin/items | 改名\ndemo | POST admin/items | 排序\n'), /POST admin\/items：\[冻结\] 里有 3 条，目标分支上是 2 条/);
  green(t, list('demo | POST admin/items | 改名\n', ''));
});

test('冻结的挪去「不算」判红，借 * 归类也不行', t => {
  red(t, { [LIST]: swap(swap(BASE[LIST], 'demo | things.drop | 删东西\n', ''), 'demo | things.list | 只读\n', 'demo | things.list + things.drop | 只读\n') }, /things\.drop：目标分支上是冻结的，不能挪去 \[不算\]/);
  red(t, { [LIST]: swap(swap(BASE[LIST], 'demo | coda.removeFriendNode | 删节点\n', ''), 'coda.copy + ', 'coda.copy + coda.removeFriendNode + ') }, /coda\.removeFriendNode：目标分支上是冻结的/);
});

test('「不算」要写理由，新增的单独列出来', t => {
  const more = main("'things.list': () => []", "'things.list': () => [], 'things.count': () => 1");
  const { problems } = run(t, { ...more, ...list('demo | things.list | 只读\n', 'demo | things.list | 只读\ndemo | things.count |\n') });
  assert.match(problems.join('\n'), /缺理由/);
  const { added } = green(t, { ...more, ...list('demo | things.list | 只读\n', 'demo | things.list | 只读\ndemo | things.count | 只数一数\n') });
  assert.deepEqual(added, ['demo：things.count（只数一数）']);
  // 说页面没用的，页面里不能有这个名字。
  red(t, list('demo | things.list | 只读\n', 'demo | things.list | 页面没用，只读\n'), /页面里出现了这个名字/);
});

test('源码里没有了、名单里还有的判红', t => {
  red(t, main(", 'things.drop': id => id", ''), /things\.drop：源码里已经没有了，从 scripts\/page-writes\.txt 的 \[冻结\] 里删掉/);
  red(t, main("'things.list': () => [], ", ''), /things\.list：源码里已经没有了，从 scripts\/page-writes\.txt 的 \[不算\] 里删掉/);
});

test('命令行和分叉点上的名单比；目标分支还没有名单时只对照源码', t => {
  const repo = gitRepo(t), cli = (...args) => spawnSync(process.execPath, [`${ROOT}/scripts/page-writes.mjs`, ...args], { cwd: repo.dir, encoding: 'utf8' });
  repo.commit({ ...BASE, [LIST]: 'x' });
  repo.git('rm', '-q', LIST); repo.commit();
  repo.git('checkout', '-qb', 'first');
  repo.commit({ [LIST]: BASE[LIST] });
  const first = cli('main');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /main 上还没有 scripts\/page-writes\.txt，这次只对照源码\n插件页面不走协议操作的写动作 5 条（demo 5）/);
  repo.git('checkout', '-qb', 'second');
  repo.commit({ ...main("'things.drop': id => id", "'things.drop': id => id, 'things.wipe': () => 1"), ...list('[不算]\n', 'demo | things.wipe | 全删\n[不算]\n') });
  const second = cli('first');
  assert.equal(second.status, 1);
  assert.match(second.stderr, /things\.wipe：\[冻结\] 里有 1 条，目标分支上是 0 条/);
});

test('真实源码和名单对得上，正好 34 条', () => {
  const scanned = scanPlugins(ROOT), { problems, perPlugin, total, unclear } = check(scanned, readFileSync(`${ROOT}/${LIST}`, 'utf8'));
  assert.deepEqual(problems, []);
  assert.equal(total, 34);
  assert.deepEqual(Object.fromEntries(perPlugin), { friends: 14, 'friend-chat': 9, 'model-router': 6, 'remote-browser': 4, 'space-butler': 1 });
  assert.equal(unclear, 1);
});

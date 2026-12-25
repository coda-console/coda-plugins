// 插件页面的编译、假桥与预览：用 test/fixtures/views 的样例页面和假页面库副本，每个用例复制到临时目录。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildViews, compileViews, typeProblems, viewProblems } from '../../scripts/build-views.mjs';
import { viewPackageProblems } from '../../scripts/check-plugins.mjs';
import { startPreview } from '../../scripts/preview-view.mjs';
import { lockProblems, syncViewKit } from '../../scripts/sync-view-kit.mjs';
import { createFakeCoda } from '../../scripts/view-kit/fake-coda.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const VIEW = 'plugins/sample/view';

function temporary(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'coda-views-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function sample(t) {
  const root = temporary(t);
  cpSync(join(REPO, 'test/fixtures/views'), root, { recursive: true });
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'), 'dir');
  return root;
}
const read = (root, file) => readFileSync(join(root, file), 'utf8');
const edit = (root, file, from, to) => writeFileSync(join(root, file), read(root, file).replace(from, to));
const until = async check => {
  for (let i = 0; i < 500 && !check(); i++) await delay(10);
  assert.ok(check(), '等的事没有发生');
};

test('编译：三个导入改写成 App 的地址，同目录模块打进来，中文与标识符原样，样式进 html', async t => {
  const outputs = await compileViews(sample(t));
  const js = outputs.get(`${VIEW}/list.js`), html = outputs.get(`${VIEW}/list.html`);
  assert.deepEqual([...new Set([...js.matchAll(/from "([^"]+)"/g)].map(match => match[1]))].sort(),
    ['react-jsx-runtime.js', 'react.js', 'view.js'].map(file => `coda-view://lib/v1/${file}`));
  assert.match(js, /^\/\/ 由 scripts\/build-views\.mjs 从 list\.page\.tsx 生成，不要手改。\n/);
  assert.match(js, /function Row\(\{ source, onToggle \}\)/);
  assert.match(js, /const \[失败, set失败\] = useState\(""\)/);
  assert.match(html, /<!-- 由 scripts\/build-views\.mjs 从 list\.page\.tsx 生成/);
  assert.match(html, /href="coda-view:\/\/lib\/v1\/view\.css"/);
  assert.ok(html.includes(read(join(REPO, 'test/fixtures/views'), `${VIEW}/list.css`)));
});

test('编译：别的裸模块和代码里导入样式都报错', async t => {
  const root = sample(t), page = `${VIEW}/list.page.tsx`, original = read(root, page);
  writeFileSync(join(root, page), `import { createRoot } from "react-dom";\ncreateRoot(document.body);\n${original}`);
  await assert.rejects(compileViews(root), /list\.page\.tsx:1:.*不能导入 "react-dom"：页面只能导入 coda\/view、react、react\/jsx-runtime/s);
  writeFileSync(join(root, page), `import "./list.css";\n${original}`);
  await assert.rejects(compileViews(root), /样式写在 list\.css 里/);
});

test('编译：换一个目录编出来逐字节相同，没变不重写', async t => {
  const [first, second] = [sample(t), sample(t)];
  assert.deepEqual(await compileViews(first), await compileViews(second));
  assert.deepEqual(await buildViews(first), [`${VIEW}/list.js`, `${VIEW}/list.html`]);
  assert.deepEqual(await buildViews(first), []);
});

test('--check：产物缺了或过期就失败，说出文件和命令', async t => {
  const root = sample(t);
  cpSync(join(REPO, 'scripts/build-views.mjs'), join(root, 'scripts/build-views.mjs'));
  const check = () => spawnSync(process.execPath, [join(root, 'scripts/build-views.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(check().status, 1);
  await buildViews(root);
  assert.equal(check().status, 0);
  edit(root, `${VIEW}/rows.tsx`, '停用', '关掉');
  const stale = check();
  assert.equal(stale.status, 1);
  assert.equal(stale.stderr.trim(), `${VIEW}/list.js 过期了：跑 npm run build:views`);
  assert.doesNotMatch(read(root, `${VIEW}/list.js`), /关掉/);
});

test('--check：没有页面时直接通过', async t => {
  const root = sample(t);
  rmSync(join(root, `${VIEW}/list.page.tsx`));
  assert.deepEqual(await viewProblems(root), []);
});

test('类型检查用副本里的 view.d.ts；还没有副本时说清楚并跳过', async t => {
  const root = sample(t);
  assert.deepEqual(typeProblems(root), []);
  edit(root, `${VIEW}/rows.tsx`, 'source.spec.name', 'source.spec.title');
  assert.match(typeProblems(root).join('\n'), /rows\.tsx.*title/s);
  rmSync(join(root, 'scripts/view-kit/v1/view.d.ts'));
  const log = t.mock.method(console, 'log', () => {});
  assert.deepEqual(typeProblems(root), []);
  assert.match(log.mock.calls[0].arguments[0], /还没有页面库副本.*跳过类型检查/);
});

test('页面源文件与假数据不进 npm 包', t => {
  const plugins = join(sample(t), 'plugins');
  assert.deepEqual(viewPackageProblems(plugins), []);
  edit(plugins, 'sample/package.json', ', "!view/*.page.tsx", "!view/*.preview.ts"', '');
  const problems = viewPackageProblems(plugins);
  assert.equal(problems.length, 2);
  assert.match(problems.join('\n'), /view\/list\.page\.tsx/);
  assert.match(problems.join('\n'), /view\/list\.preview\.ts/);
});

test('页面库副本与 lock 一致', t => {
  assert.deepEqual(lockProblems(), []);
  const client = temporary(t), root = temporary(t);
  cpSync(join(REPO, 'test/fixtures/views/scripts/view-kit/v1'), join(client, 'some/where'), { recursive: true });
  writeFileSync(join(client, 'some/where/view-shared.js'), 'export {};\n');
  writeFileSync(join(client, 'some/where/other.js'), 'export {};\n');
  cpSync(join(REPO, 'test/fixtures/views/scripts'), join(root, 'scripts'), { recursive: true });
  assert.deepEqual(syncViewKit(client, root), ['react-jsx-runtime.js', 'react.js', 'view-LICENSES', 'view-shared.js', 'view.css', 'view.d.ts', 'view.js']);
  assert.deepEqual(lockProblems(root), []);
  writeFileSync(join(root, 'scripts/view-kit/v1/view.js'), '// 手改\n');
  rmSync(join(root, 'scripts/view-kit/v1/react.js'));
  assert.deepEqual(lockProblems(root).map(problem => problem.split(' ')[0]), ['scripts/view-kit/v1/react.js', 'scripts/view-kit/v1/view.js']);
  rmSync(join(client, 'some/where/view.d.ts'));
  assert.throws(() => syncViewKit(client, root), /应恰有一个，找到 0 个/);
});

// 在 Node 里跑编出来的 html 的启动脚本：页面库地址指到一个只记 definePage 的替身，document 只做它用到的那点。
test('打开页面：正常；页面库 404 或缺导出提示更新 App；自己的脚本坏了可以重试', async t => {
  const root = sample(t);
  await buildViews(root);
  const html = read(root, `${VIEW}/list.html`);
  const script = html.slice(html.indexOf('<script type="module">') + 22, html.lastIndexOf('</script>'));
  const stub = join(root, 'library.mjs');
  writeFileSync(stub, `export const definePage = () => { globalThis.opened++; };
export const records = () => ({}), call = () => {}, useState = () => [], jsx = () => ({}), jsxs = jsx;\n`);
  let missing = false, library = stub;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (!specifier.startsWith('coda-view://lib/v1/')) return next(specifier, context);
      if (missing) throw Object.assign(new Error(`404: ${specifier}`), { code: 'ERR_MODULE_NOT_FOUND' });
      return { url: pathToFileURL(specifier.endsWith('/view.js') ? library : stub).href, shortCircuit: true };
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis.document; delete globalThis.opened; });
  t.mock.method(console, 'error', () => {});
  let body;
  const element = () => ({ children: [], append(...nodes) { this.children.push(...nodes); }, remove() { body.children.splice(body.children.indexOf(this), 1); } });
  const built = read(root, `${VIEW}/list.js`);
  // 模块按地址缓存，每种打开结果换一份启动脚本和页面脚本。
  const open = async (name, module) => {
    body = element();
    globalThis.document = { body, createElement: element };
    globalThis.opened = 0;
    writeFileSync(join(root, VIEW, `${name}.js`), module);
    writeFileSync(join(root, VIEW, `open-${name}.js`), script.replace("'./list.js'", `'./${name}.js'`));
    await import(pathToFileURL(join(root, VIEW, `open-${name}.js`)).href);
  };

  await open('fine', built);
  await until(() => globalThis.opened === 1);
  assert.equal(body.children.length, 0);

  missing = true;
  await open('old', built);
  await until(() => body.children.length);
  assert.equal(body.children[0].textContent, '这个页面要新版 Coda App 才能打开，请更新 App');

  missing = false;
  library = join(root, 'older.mjs');
  writeFileSync(library, 'export const definePage = () => {}, records = () => ({});\n'); // 比页面旧：没有 call
  await open('older', built);
  await until(() => body.children.length);
  assert.equal(body.children[0].textContent, '这个页面要新版 Coda App 才能打开，请更新 App');
  assert.equal(body.children[0].children.length, 0);

  library = stub;
  await open('broken', 'throw new Error("坏了");\n');
  await until(() => body.children.length);
  const [message, , retry] = body.children[0].children;
  assert.equal(message, '页面没读出来');
  assert.equal(retry.textContent, '重试');
  writeFileSync(join(root, VIEW, 'broken.js'), built);
  retry.onclick();
  await until(() => globalThis.opened === 1);
  assert.equal(body.children.length, 0);
});

const data = () => ({
  machines: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }],
  records: [{ kind: 'demo/item@1', id: 'one', spec: { n: 1 } }, { kind: 'demo/item@1', id: 'two', owner: 'b', spec: { n: 2 } }],
  operations: { 'demo/item@1': { add: (record, { by }, fake) => fake.write(record, { n: record.spec.n + by }) } },
});
const ref = { kind: 'demo/item@1', id: 'one' };

test('假桥：断线值去重按机器顺序，没变不发，登记时已断线的隔一拍补一次', async () => {
  const { coda, control } = createFakeCoda(data());
  const early = [], late = [];
  coda.on('offline', ids => early.push(ids));
  control.offline(['b', 'a', 'b']);
  control.offline(['a', 'b']);
  assert.deepEqual(early, [['a', 'b']]);
  coda.on('offline', ids => late.push(ids));
  assert.deepEqual(late, []);
  await delay(5);
  assert.deepEqual(late, [['a', 'b']]);
  await assert.rejects(coda.get(ref), { code: 'unavailable', effects: 'none' });
  control.offline([]);
  assert.deepEqual(early, [['a', 'b'], []]);
  assert.equal((await coda.get(ref)).spec.n, 1);
});

test('假桥：换会话和参数发 context；coda.machine 与真桥一样不可改', () => {
  const { coda, control } = createFakeCoda({ ...data(), args: { tab: 1 } });
  const told = [];
  coda.on('context', about => told.push(about));
  control.context({ session: 's2', args: { tab: 2 } });
  assert.deepEqual(told, [{ session: 's2', args: { tab: 2 }, project: null, composer: false, opening: 0 }]);
  assert.deepEqual(coda.args, { tab: 2 });
  assert.throws(() => { coda.machine = coda.machines[1]; }, TypeError);
  assert.equal(coda.machine.id, 'a');
});

test('假桥：旁边有输入框才放得进去，能让它失败；再打开一次换参数并计数', async () => {
  const shared = [], { coda, control } = createFakeCoda(data(), { onShare: item => shared.push(item) });
  const item = { to: 'composer', title: '甲', kind: '条目', excerpt: '甲的内容', args: { id: 'one' } };
  await assert.rejects(coda.share(item), /旁边没有这个会话的输入框/);
  control.context({ composer: true });
  control.fail('share', { code: 'conflict', message: '输入框正在填写卡片' });
  await assert.rejects(coda.share(item), { code: 'conflict' });
  control.fail('share');
  await coda.share(item);
  assert.deepEqual([control.shared, shared], [item, [item]]);
  control.open(item.args);
  assert.deepEqual([coda.args, coda.context.composer, coda.context.opening], [{ id: 'one' }, true, 1]);
});

test('假桥：两台机器上同一个记录 ID 各是各的，按持有机读写删', async () => {
  const kind = 'demo/item@1', local = { kind, id: 'local' };
  const { coda, control } = createFakeCoda({
    ...data(),
    records: [{ ...local, spec: { n: 1 } }, { ...local, owner: 'b', spec: { n: 2 } }],
    operations: { [kind]: { add: data().operations[kind].add, read: record => record.spec.n } },
  });
  const on = { machine: 'b' }, numbers = entries => entries.map(entry => entry.spec.n);
  const told = [];
  await coda.watch(kind, change => told.push(`${change.type} ${change.entry.owner} ${change.entry.spec.n}`));
  assert.deepEqual(told, ['ADDED a 1', 'ADDED b 2']);
  assert.deepEqual(numbers(await coda.list(kind)), [1, 2]);
  assert.deepEqual(numbers(await coda.list(kind, { scope: 'local' }, on)), [2]);
  assert.equal((await coda.get(local)).spec.n, 1);
  assert.equal((await coda.get(local, on)).spec.n, 2);
  await coda.call(local, 'add', { by: 10 }, on);
  assert.equal(await coda.query(local, 'read', {}, on), 12);
  assert.equal(await coda.query(local, 'read'), 1);
  control.write({ ...local, owner: 'b' }, { n: 5 });
  control.remove({ ...local, owner: 'b' });
  assert.deepEqual(told.slice(2), ['MODIFIED b 12', 'MODIFIED b 5', 'DELETED b 5']);
  assert.deepEqual(numbers(await coda.list(kind)), [1]);
});

test('假桥：操作改记录，能变慢、失败，记下复制的文字；没实现的成员一用就抛', async () => {
  const { coda, control } = createFakeCoda(data());
  await coda.call(ref, 'add', { by: 2 });
  assert.equal((await coda.get(ref)).spec.n, 3);
  control.fail('add', { code: 'timeout', effects: 'unknown' });
  await assert.rejects(coda.call(ref, 'add', { by: 1 }), { code: 'timeout', effects: 'unknown' });
  control.fail('add');
  control.slow('add', 60);
  const started = Date.now();
  await coda.query(ref, 'add', { by: 1 });
  assert.ok(Date.now() - started >= 50);
  await coda.copy('路径');
  assert.equal(control.copied, '路径');
  assert.throws(() => coda.open, /假桥没有实现 window\.coda\.open/);
});

test('预览：页面里先装假桥，库地址换成本地的，旧版 App 下是 404，源文件改了重编并通知', async t => {
  const root = sample(t);
  const preview = await startPreview('sample', root);
  t.after(() => preview.close());
  const get = path => fetch(new URL(path, preview.url));
  assert.match(await (await get('/')).text(), /sandbox="allow-scripts"/);
  const page = await get('/plugin/view/list.html'), text = await page.text();
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.ok(text.indexOf('window.coda = coda') < text.indexOf('<script type="module">'));
  assert.doesNotMatch(await (await get('/plugin/view/list.js')).text(), /coda-view:/);
  assert.equal((await get('/lib/v1/view.js')).status, 200);
  assert.match(await (await get('/old/plugin/view/list.js')).text(), /"\/old\/lib\/v1\/view\.js"/);
  assert.equal((await get('/old/lib/v1/view.js')).status, 404);
  assert.equal((await get('/plugin/..%2f..%2fscripts%2fview-kit%2fv1%2freact.js')).status, 404);

  const events = (await get('/events')).body.getReader();
  await events.read();
  edit(root, `${VIEW}/rows.tsx`, '停用', '关掉');
  await until(() => read(root, `${VIEW}/list.js`).includes('关掉'));
  assert.match(new TextDecoder().decode((await events.read()).value), /^data: \{\}/);
  await events.cancel();
});

test('预览：只编、只盯指定的那一页和它的依赖，别的页面有错不影响', async t => {
  const root = sample(t), other = `${VIEW}/other.page.tsx`, words = 'plugins/sample/lib/words.mjs';
  writeFileSync(join(root, other), 'import "react-dom";\n');
  mkdirSync(join(root, 'plugins/sample/lib'));
  writeFileSync(join(root, words), 'export const stop = "停用";\n');
  edit(root, `${VIEW}/rows.tsx`, 'export interface', 'import { stop } from "../lib/words.mjs";\nexport interface');
  edit(root, `${VIEW}/rows.tsx`, '"停用"', 'stop');
  const preview = await startPreview('sample/list', root);
  t.after(() => preview.close());
  const events = (await fetch(new URL('/events', preview.url))).body.getReader();
  await events.read();

  writeFileSync(join(root, other), 'import "react-dom/client";\n');
  await delay(500);
  // 别的页面改动要是也通知了，下面读到的就是它那一条，这时产物还没换。
  writeFileSync(join(root, words), 'export const stop = "关掉";\n');
  assert.equal(new TextDecoder().decode((await events.read()).value), 'data: {}\n\n');
  assert.match(read(root, `${VIEW}/list.js`), /关掉/);
  await events.cancel();
});

test('预览：view/ 里的静态资源改了也通知', async t => {
  const root = sample(t), icon = join(root, VIEW, 'icon.svg');
  writeFileSync(icon, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const preview = await startPreview('sample/list', root);
  t.after(() => preview.close());
  const events = (await fetch(new URL('/events', preview.url))).body.getReader();
  await events.read();
  writeFileSync(icon, '<svg xmlns="http://www.w3.org/2000/svg" width="16"/>');
  const { value } = await Promise.race([events.read(), delay(5000, {}, { ref: false })]);
  assert.equal(new TextDecoder().decode(value), 'data: {}\n\n');
  await events.cancel();
});

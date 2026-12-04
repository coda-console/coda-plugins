// 旧版客户端没有 coda-view://lib/v1/accord-name.js（404）：好友页照常启动，昵称显示原来的纯文字，没有未捕获的异常。
// 单独一个文件：页面的适配模块在进程里只加载一次，加载结果会带到同一进程的别的用例。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identityTitles } from '@coda-console/protocol/accord';
import { flush, openPage } from '../view-dom.mjs';

globalThis.codaViewMissing = ['coda-view://lib/v1/accord-name.js'];

const A = { id: 'a', name: 'A' };
const ME = `ed25519:24005142202c7fffffffffffffffffffffffffffffffffffffffffff00000ae8`, FRIEND = `ed25519:24005142202c7fffffffffffffffffffffffffffffffffffffffffff00000f40`;
const TITLES = identityTitles([ME, FRIEND]);
const PROXY = { key: 'k1', grant: 'g1', holder: FRIEND, name: 'box@sakura #0000', os: 'linux', user: 'u', status: 'available', machineName: 'box', ownerAuthor: FRIEND, ownerTitle: 'sakura #0000' };
const cls = n => n.className || n.attrs.class || '';

test('without accord-name.js the page still starts and shows hero, friend row, detail and proxy row as plain text, with no uncaught error', async t => {
  const uncaught = [];
  const record = error => uncaught.push(error);
  process.on('uncaughtException', record);
  process.on('unhandledRejection', record);
  t.after(() => { process.off('uncaughtException', record); process.off('unhandledRejection', record); });
  const handlers = [];
  const coda = {
    machine: A, machines: [A], getState: () => ({}), setState() {}, on: (type, fn) => handlers.push([type, fn]), copy: async () => {}, toolbar: async () => {}, header: async () => {},
    watch: async (kind, cb) => { cb({ type: 'ADDED', entry: { owner: 'a', spec: { author: ME }, status: { friends: [{ node: 'n1', author: FRIEND, bound: true }] } } }); return { dispose() {} }; },
    list: async () => [], query: async () => ({ records: [] }), call: async () => ({}),
    postMessage: async (msg, options) => {
      const value = { 'grants.list': { grants: [] }, 'proxies.list': [PROXY] }[msg.type] ?? [];
      setImmediate(() => page.reply({ type: 'reply', rid: msg.rid, ok: true, value }, { id: options.machine }));
    },
  };
  const page = await openPage(t, 'plugins/friends/view/app.mjs', coda);
  await flush();
  const hero = page.all(n => cls(n).startsWith('hero-name '))[0];
  assert.equal(hero.textContent, TITLES.get(ME));
  const [tile] = page.all(n => n.tag === 'button' && cls(n).startsWith('f-tile'));
  assert.equal(tile.attrs['aria-label'], `${TITLES.get(FRIEND)}，已互认`);
  assert.equal(page.all(n => cls(n).startsWith('f-name truncate'))[0].textContent, TITLES.get(FRIEND));
  assert.deepEqual(page.all(n => n.attrs['data-accord-style'] !== undefined), [], 'nothing is styled');
  tile.fire('click');
  await flush();
  assert.equal(page.all(n => cls(n).startsWith('mini-name'))[0].textContent, TITLES.get(FRIEND));
  assert.ok(page.text().includes(TITLES.get(FRIEND)));
  assert.equal(page.all(n => cls(n).startsWith('g-name'))[0].textContent, 'box@sakura #0000', 'the proxy row falls back to the plain name');
  assert.deepEqual(uncaught, []);
});

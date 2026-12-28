import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fixture, command, gateway, host } from './helpers.mjs';
import { GitProvider } from '../../../plugins/git/lib/provider.mjs';
import { activate, deactivate } from '../../../plugins/git/main.mjs';
import { REGISTRY, SOURCE } from '../../../plugins/git/lib/definitions.mjs';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { repository } from '../../../plugins/git/lib/git.mjs';
import { definitionProblem, ownedProtocolsProblem } from '@coda-console/protocol/protocol';
import { manifestProblem, pointProblem } from '@coda-console/protocol/validate';

const manifest = JSON.parse(readFileSync(new URL('../../../plugins/git/package.json', import.meta.url), 'utf8'));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const get = (h, id) => h.objects.get(`${SOURCE}/${id}`);
// The management routes of the service, as its callers reach them.
async function request(h, url, body = {}, { caller = { local: true }, method = 'POST' } = {}) {
  const response = await h.served.serve('repository', new Request(`http://service${url}`, { method,
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) }), { caller });
  return { code: response.status, value: await response.json() };
}
const address = id => `/v1/records/git%2Fsource%401/${id}/streams/transport`;
async function register(h, name, spec) {
  const { code, value } = await request(h, `/sources/${name}`, { spec });
  assert.equal(code, 200, value.error);
  return value.id;
}
const remove = async (h, name) => assert.equal((await request(h, `/sources/${name}/delete`)).code, 200);

async function setup(t) {
  const dir = await fixture(t), h = host(t, join(dir, '.git', 'coda-state'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  const id = await register(h, 'source', { path: dir });
  return { dir, h, provider, id };
}

test('清单有 git/source@1 与 git/registry@1，定义合乎格式与命名空间，登记处的操作归会话可用的权限组 manage，spec 有登记名，拒绝多余字段，流 transport 归权限组 fetch，只给预览渠道', () => {
  const dir = fileURLToPath(new URL('../../../plugins/git/', import.meta.url));
  assert.equal(manifestProblem(manifest, dir), null);
  assert.equal(ownedProtocolsProblem(manifest), null);
  for (const definition of manifest.contributes.protocols) assert.equal(definitionProblem(definition, { namespace: 'git', where: definition.name }), null);
  assert.deepEqual(manifest.contributes.protocols.map(definition => definition.name), [SOURCE, REGISTRY]);
  assert.deepEqual(manifest.contributes.protocolImplementations, [SOURCE, REGISTRY]);
  assert.deepEqual(manifest.coda, { channels: ['preview'] });
  const [{ streams, capabilities }] = manifest.contributes.protocols;
  assert.deepEqual(Object.entries(streams).map(([name, { shape, subprotocol, input }]) => ({ name, shape, subprotocol, input })),
    [{ name: 'transport', shape: 'http', subprotocol: 'git-smart-http/2', input: { type: 'object', additionalProperties: false } }]);
  assert.deepEqual(capabilities, { fetch: { title: '读取 Git 源和它的代码', read: true, streams: ['transport'], audiences: { plugin: {} } } });
  assert.deepEqual(manifest.contributes.protocols[1].capabilities,
    { manage: { title: '让这台机器的会话登记、查看、撤下这台机器上的 Git 源', operations: ['register', 'get', 'delete'], audiences: { plugin: { sessions: true } } } });
  assert.equal(manifest.engines.coda, 108);
  const valid = spec => pointProblem(manifest.contributes.protocols[0].spec, spec, 'spec') === null;
  assert.equal(valid({ name: 'repo', path: '/tmp/repo' }), true);
  assert.equal(valid({ path: '/tmp/repo' }), false);
  assert.equal(valid({ name: 'a/b', path: '/tmp/repo' }), false);
  assert.equal(valid({ name: 'repo', path: '/tmp/repo', machine: 'remote' }), false);
});

test('登记的源以名字为 key，ID 是宿主由它派生的，名字也写进 spec，就绪并发布读取地址；删除后不再可读', async t => {
  const { dir, h, provider, id } = await setup(t);
  assert.equal(id, h.id('source')); assert.match(id, UUID);
  assert.equal(get(h, id).key, 'source');
  assert.deepEqual(get(h, id).spec, { path: dir, name: 'source' });
  assert.deepEqual(get(h, id).status, { ready: true, url: address(id) });
  const repo = await provider.lookup(id), expected = await repository(dir);
  assert.deepEqual([repo.path, repo.gitDir, repo.commonDir], [expected.path, expected.gitDir, expected.commonDir]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.git', 'coda-state', 'sources.json'), 'utf8')),
    { version: 2, sources: { source: { spec: { path: dir, name: 'source' }, identity: { path: expected.path, gitDir: expected.gitDir, commonDir: expected.commonDir } } } });
  await remove(h, 'source');
  assert.equal(get(h, id), undefined);
  assert.equal(await provider.lookup(id), null);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.git', 'coda-state', 'sources.json'), 'utf8')), { version: 2, sources: {} });
});

test('登记的源经只读 smart HTTP 可 fetch 分支，快照 ref 不可取', async t => {
  const { dir, h, provider, id } = await setup(t);
  const hidden = await command(dir, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'hidden']);
  const ref = `refs/coda/snapshots/${'e'.repeat(64)}`;
  await command(dir, ['update-ref', ref, hidden]);
  const { base } = await gateway(t, h.served), url = base + get(h, id).status.url;
  const target = join(dir, 'client'); await mkdir(target); await command(target, ['init']);
  await command(target, ['-c', 'protocol.version=2', 'fetch', url, 'refs/heads/main:refs/heads/main']);
  assert.equal(await command(target, ['rev-parse', 'main']), await command(dir, ['rev-parse', 'main']));
  assert.ok(!(await command(target, ['-c', 'protocol.version=2', 'ls-remote', url])).includes('refs/coda/'));
  await assert.rejects(command(target, ['-c', 'protocol.version=2', 'fetch', url, `${ref}:refs/heads/hidden`]));
});

test('管理接口按名字、仅接受本机身份，更新整份 spec 并保留 status，错误都是 { error: { message } }，不再有 /snapshots、/publish、/repos', async t => {
  const { dir, h, id } = await setup(t);
  assert.equal((await request(h, '/sources/foreign', { spec: { path: dir } }, { caller: { role: 'backend', device: 'backend:test' } })).code, 403);
  assert.equal((await request(h, '/sources/foreign', { spec: { path: dir } }, { caller: { role: 'client', device: 'phone' } })).code, 403);
  assert.deepEqual([...h.objects.keys()], [`${SOURCE}/${id}`]);
  const old = get(h, id);
  assert.equal(await register(h, 'source', { path: dir }), id);
  assert.deepEqual(get(h, id), old);
  const refused = await request(h, '/sources/source', { spec: { path: join(dir, 'missing') } });
  assert.equal(refused.code, 400); assert.deepEqual(get(h, id), old);
  const second = await register(h, 'second', { path: dir });

  assert.match(second, UUID); assert.notEqual(second, id);
  assert.deepEqual(get(h, second).spec, { path: dir, name: 'second' }); assert.equal(get(h, second).status.ready, true);
  const read = await request(h, '/sources/second', {}, { method: 'GET' });
  assert.equal(read.code, 200); assert.equal(read.value.id, second); assert.equal(read.value.spec.name, 'second');
  await remove(h, 'second');
  assert.equal(get(h, second), undefined);
  assert.equal((await request(h, '/sources/second', {}, { method: 'GET' })).code, 404);
  assert.equal((await request(h, '/sources/second/delete')).code, 404);
  // Registered again, the name gives the same ID.
  assert.equal(await register(h, 'second', { path: dir }), second);
  assert.equal((await request(h, '/sources/source/publish', { enabled: true })).code, 404);
  assert.equal((await request(h, '/snapshots/job', { spec: {} })).code, 404);
  assert.deepEqual(await request(h, `/repos/${id}/info/refs?service=git-upload-pack`, {}, { method: 'GET' }), { code: 404, value: { error: { message: '未知管理路径' } } });
  assert.deepEqual(await request(h, '/sources/source', {}, { method: 'PUT' }), { code: 405, value: { error: { message: '需要 GET 或 POST' } } });
  assert.deepEqual(await request(h, '/sources/source', { spec: { path: 'x'.repeat(65536) } }), { code: 413, value: { error: { message: '请求体过大' } } });
});

test('本机的会话经登记处 git/registry@1 登记、读、撤下源；别台、访客、本机插件、没有调用方的一律 forbidden，什么也不改', async t => {
  const dir = await fixture(t), h = host(t, join(dir, '.git', 'coda-state'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  const [registry] = await h.served.coda.list(REGISTRY, { scope: 'local' }), record = { kind: REGISTRY, id: registry.id };
  assert.deepEqual([registry.owner, registry.spec], [TEST_OWNER, { name: 'Git 源' }]);
  const session = { machine: TEST_OWNER, parent: { kind: 'coda/thread@1', id: 'thread' } };
  const call = (operation, input, caller = session) => h.served.call(record, operation, input, { caller });
  for (const caller of [{ ...session, machine: 'other' }, { ...session, principal: { subject: 'guest', owner: false, grant: 'g', project: 'p' } }, null,
    { machine: TEST_OWNER, plugin: 'other' }])
    for (const [operation, input] of [['register', { name: 'source', path: dir }], ['get', { name: 'source' }], ['delete', { name: 'source' }]])
      await assert.rejects(call(operation, input, caller), { code: 'forbidden', effects: 'none' });
  assert.equal(h.objects.size, 0);

  const id = h.id('source');
  assert.deepEqual(await call('register', { name: 'source', path: dir }, { ...session, principal: { subject: 'me', owner: true } }), { kind: SOURCE, id });
  assert.deepEqual(get(h, id).spec, { path: dir, name: 'source' }); assert.equal(get(h, id).status.ready, true);
  assert.deepEqual(await call('get', { name: 'source' }), { id, key: 'source', spec: { path: dir, name: 'source' }, status: get(h, id).status });
  // The same logic as the service's: the HTTP entrance reads what the operation registered.
  assert.equal((await request(h, '/sources/source', {}, { method: 'GET' })).value.id, id);
  await assert.rejects(call('register', { name: 'source', path: join(dir, 'missing') }));
  assert.equal(get(h, id).spec.path, dir);
  assert.deepEqual(await call('delete', { name: 'source' }), { kind: SOURCE, id });
  assert.equal(get(h, id), undefined); assert.equal(await provider.lookup(id), null);
  await assert.rejects(call('get', { name: 'source' }), { code: 'not_found', effects: 'none' });
  await assert.rejects(call('delete', { name: 'source' }), { code: 'not_found', effects: 'none' });
});

test('登记处的 get 只读落定的登记：撤下、首次登记的 replace 未定时等它定案，被拒回滚后读到的是原样', async t => {
  const { dir, h, id } = await setup(t);
  const [registry] = await h.served.coda.list(REGISTRY, { scope: 'local' }), session = { machine: TEST_OWNER, parent: { kind: 'coda/thread@1', id: 'thread' } };
  const call = (operation, input) => h.served.call({ kind: REGISTRY, id: registry.id }, operation, input, { caller: session });
  const pending = async () => {
    const replace = h.coda.replace;
    let refuse; const entered = new Promise(resolve => { h.coda.replace = () => { h.coda.replace = replace; resolve(); return new Promise((_, reject) => { refuse = () => reject(new Error('宿主拒绝写入')); }); }; });
    return { entered, refuse: () => refuse() };
  };
  let replace = await pending();
  const deleting = call('delete', { name: 'source' }); await replace.entered;
  const reading = call('get', { name: 'source' });
  replace.refuse(); await assert.rejects(deleting);
  assert.equal((await reading).id, id);
  replace = await pending();
  const registering = call('register', { name: 'first', path: dir }); await replace.entered;
  const missing = call('get', { name: 'first' }), served = request(h, '/sources/first', {}, { method: 'GET' });
  replace.refuse(); await assert.rejects(registering);
  await assert.rejects(missing, { code: 'not_found' }); assert.equal((await served).code, 404);
});

test('登记处登记时 put 被拒：源已登记，报的副作用是 some，不是 none', async t => {
  const dir = await fixture(t), h = host(t, join(dir, '.git', 'coda-state'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  const [registry] = await h.served.coda.list(REGISTRY, { scope: 'local' }), put = h.coda.put;
  h.coda.put = async () => { h.coda.put = put; throw Object.assign(new Error('宿主拒绝写入'), { code: 'forbidden', effects: 'none' }); };
  await assert.rejects(h.served.call({ kind: REGISTRY, id: registry.id }, 'register', { name: 'first', path: dir }, { caller: { machine: TEST_OWNER } }),
    { effects: 'some', message: '宿主拒绝写入' });
  assert.deepEqual(get(h, h.id('first')).spec, { path: dir, name: 'first' }); assert.ok(provider.sources.has('first'));
});

test('同名的两个首次登记同时到达，只有一条记录', async t => {
  const dir = await fixture(t), h = host(t, join(dir, '.git', 'coda-state'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  const [first, second] = await Promise.all([register(h, 'source', { path: dir }), register(h, 'source', { path: dir })]);

  assert.equal(second, first);
  assert.deepEqual([...h.objects.keys()], [`${SOURCE}/${first}`]);
  assert.equal(get(h, first).status.ready, true);
  await remove(h, 'source');
  assert.equal(h.objects.size, 0);
});

test('源路径暂时失效时不可读，恢复后复用原身份重新就绪', async t => {
  const dir = await fixture(t), path = join(dir, '.git', 'source-link');
  await symlink(dir, path);
  const h = host(t, join(dir, '.git', 'state'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  const id = await register(h, 'source', { path });
  assert.equal(get(h, id).status.ready, true);
  await unlink(path); await provider.reconcile('source');
  assert.equal(get(h, id).status.ready, false);
  assert.equal(await provider.lookup(id), null);
  await symlink(dir, path); await provider.reconcile('source');
  assert.equal(get(h, id).status.ready, true);
  assert.ok(await provider.lookup(id));
});

test('源符号链接换仓库后拒绝读取，重启仍须重新登记', async t => {
  const a = await fixture(t), b = await fixture(t), path = join(a, '.git', 'source-link');
  await symlink(a, path);
  const h = host(t, join(a, '.git', 'state'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  const id = await register(h, 'source', { path });
  assert.equal(get(h, id).status.ready, true);
  await unlink(path); await symlink(b, path);
  assert.equal(await provider.lookup(id), null);
  await provider.reconcile('source');
  assert.equal(get(h, id).status.ready, false);
  assert.match(get(h, id).status.reason, /重新登记/);
  assert.equal(await provider.lookup(id), null);
  await provider.stop();
  const restarted = new GitProvider(h.coda); t.after(() => restarted.stop()); await restarted.start();
  assert.equal(get(h, id).status.ready, false);
  assert.equal(await restarted.lookup(id), null);
  await remove(h, 'source');
  const again = await register(h, 'source', { path });
  assert.equal(again, id);
  assert.equal(get(h, again).status.ready, true);
  assert.equal((await restarted.lookup(again)).path, (await repository(b)).path);
});

for (const name of ['constructor', '__proto__']) test(`源名为 ${name} 也是普通名字：登记、删后重登、重启都认得`, async t => {
  const dir = await fixture(t), h = host(t, join(dir, '.git', 'coda-state'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  const id = await register(h, name, { path: dir });
  assert.equal(get(h, id).status.ready, true);
  await remove(h, name);
  const again = await register(h, name, { path: dir });
  assert.equal(get(h, again).status.ready, true);
  await provider.stop();
  const restarted = new GitProvider(h.coda); t.after(() => restarted.stop()); await restarted.start();
  assert.equal(get(h, again).status.ready, true);
  assert.equal((await restarted.lookup(again)).path, (await repository(dir)).path);
  assert.equal((await request(h, `/sources/${name}`, {}, { method: 'GET' })).value.id, again);
});

test('启动时仓库不可用的源，修好后以相同 spec 再登记即重新核对为就绪', async t => {
  const dir = await fixture(t), state = await mkdtemp(join(tmpdir(), 'coda-git-state-')), h = host(t, state);
  t.after(() => rm(state, { recursive: true, force: true }));
  const first = new GitProvider(h.coda); await first.start();
  const id = await register(h, 'source', { path: dir });
  assert.equal(get(h, id).status.ready, true);
  await first.stop();
  await rename(join(dir, '.git'), join(dir, '.git-away'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  assert.equal(get(h, id).status.ready, false);
  assert.equal(await provider.lookup(id), null);
  await rename(join(dir, '.git-away'), join(dir, '.git'));
  assert.equal(await register(h, 'source', { path: dir }), id);

  assert.equal(get(h, id).status.ready, true);
  assert.ok(await provider.lookup(id));
});

test('启动时按 sources.json 整份给出登记的源：旧版留下、不带 key 的记录被删；旧格式的文件当作没有源', async t => {
  const a = await fixture(t), state = await mkdtemp(join(tmpdir(), 'coda-git-state-')), h = host(t, state);
  t.after(() => rm(state, { recursive: true, force: true }));
  const file = join(state, 'sources.json'), identity = await repository(a);
  const left = '7d2e9a14-3c5b-4f86-a1d0-c94b2e6f8a37';
  await writeFile(file, JSON.stringify({ gone: { path: identity.path, gitDir: identity.gitDir, commonDir: identity.commonDir } }));
  h.seed(SOURCE, left, { spec: { name: 'left', path: a }, status: { ready: true, url: `/v1/plugins/git/services/repository/repos/${left}` } });
  const first = new GitProvider(h.coda); await first.start();
  assert.equal(get(h, left), undefined);
  assert.equal(h.objects.size, 0);
  const id = await register(h, 'gone', { path: a });
  assert.equal(get(h, id).status.ready, true);
  await first.stop();
  // Replaced from the file alone: what the host holds is not read.
  h.objects.clear();
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  assert.equal(get(h, id).status.ready, true);
  assert.equal((await provider.lookup(id)).path, identity.path);
});

test('旧格式的文件按空处理，登记名恰好叫 sources 的也是：不崩，不迁移', async t => {
  const a = await fixture(t), state = await mkdtemp(join(tmpdir(), 'coda-git-state-')), h = host(t, state);
  t.after(() => rm(state, { recursive: true, force: true }));
  const identity = await repository(a);
  await writeFile(join(state, 'sources.json'), JSON.stringify({ sources: { path: identity.path, gitDir: identity.gitDir, commonDir: identity.commonDir } }));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  assert.equal(provider.sources.size, 0); assert.equal(h.objects.size, 0);
});

test('写文件失败时登记、删除都报错，内存、文件、宿主记录不变；之后别的登记不带上失败的改动', async t => {
  const { dir, h, provider, id } = await setup(t);
  const file = join(dir, '.git', 'coda-state', 'sources.json'), before = readFileSync(file, 'utf8'), records = structuredClone([...h.objects]);
  await mkdir(`${file}.tmp`);
  assert.equal((await request(h, '/sources/source/delete')).code, 400);
  assert.equal((await request(h, '/sources/second', { spec: { path: dir } })).code, 400);
  assert.deepEqual([...provider.sources.keys()], ['source']); assert.ok(await provider.lookup(id));
  assert.equal(readFileSync(file, 'utf8'), before); assert.deepEqual([...h.objects], records);
  await rm(`${file}.tmp`, { recursive: true });
  const second = await register(h, 'second', { path: dir });
  assert.deepEqual([...provider.sources.keys()], ['source', 'second']);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).sources), ['source', 'second']);
  assert.deepEqual([...h.objects.keys()].sort(), [`${SOURCE}/${id}`, `${SOURCE}/${second}`].sort());
});

test('删除时 replace 被拒：报错，文件和内存里源还在；重试删除成功，宿主记录撤下', async t => {
  const { dir, h, provider, id } = await setup(t);
  const file = join(dir, '.git', 'coda-state', 'sources.json'), before = readFileSync(file, 'utf8'), replace = h.coda.replace;
  h.coda.replace = async () => { h.coda.replace = replace; throw new Error('宿主拒绝写入'); };
  const refused = await request(h, '/sources/source/delete');
  assert.equal(refused.code, 400); assert.equal(refused.value.error.message, '宿主拒绝写入');
  assert.equal(readFileSync(file, 'utf8'), before); assert.deepEqual([...provider.sources.keys()], ['source']);
  assert.ok(await provider.lookup(id)); assert.equal(get(h, id).status.ready, true);
  await remove(h, 'source');
  assert.equal(get(h, id), undefined); assert.equal(h.objects.size, 0);
  assert.equal(await provider.lookup(id), null);
});

test('登记时 put 被拒：报错，宿主记录没有 status；重试同一个登记后补上', async t => {
  const dir = await fixture(t), h = host(t, join(dir, '.git', 'coda-state'));
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  const put = h.coda.put;
  h.coda.put = async () => { h.coda.put = put; throw new Error('宿主拒绝写入'); };
  const refused = await request(h, '/sources/first', { spec: { path: dir } }), first = h.id('first');
  assert.equal(refused.code, 400);
  assert.deepEqual(get(h, first).status, {});
  assert.equal(await register(h, 'first', { path: dir }), first);
  assert.equal(get(h, first).status.ready, true);
  assert.ok(await provider.lookup(first));
});

test('已就绪的源改路径时 replace 被拒：文件、内存不变，宿主上仍是旧 spec 和旧 status', async t => {
  const { dir, h, provider, id } = await setup(t);
  const other = await fixture(t), file = join(dir, '.git', 'coda-state', 'sources.json'), before = readFileSync(file, 'utf8');
  const status = get(h, id).status, replace = h.coda.replace;
  h.coda.replace = async () => { h.coda.replace = replace; throw new Error('宿主拒绝写入'); };
  assert.equal((await request(h, '/sources/source', { spec: { path: other } })).code, 400);
  assert.equal(readFileSync(file, 'utf8'), before); assert.equal(provider.sources.get('source').spec.path, dir);
  assert.deepEqual(get(h, id).spec, { name: 'source', path: dir });
  assert.equal(get(h, id).status.ready, true); assert.equal(get(h, id).status.url, status.url);
  assert.equal((await provider.lookup(id)).path, (await repository(dir)).path);
});

test('start 完就能取上次留下的源：首次核对都做完才开服务', async t => {
  const dir = await fixture(t), state = await mkdtemp(join(tmpdir(), 'coda-git-state-')), h = host(t, state);
  t.after(() => rm(state, { recursive: true, force: true }));
  const first = new GitProvider(h.coda); await first.start();
  const id = await register(h, 'source', { path: dir });
  await first.stop();
  const provider = new GitProvider(h.coda); t.after(() => provider.stop());
  await provider.start();
  assert.ok(await provider.lookup(id));
  const { base } = await gateway(t, h.served);
  const target = join(dir, 'client'); await mkdir(target); await command(target, ['init']);
  await command(target, ['-c', 'protocol.version=2', 'fetch', base + get(h, id).status.url, 'refs/heads/main:refs/heads/main']);
  assert.equal(await command(target, ['rev-parse', 'main']), await command(dir, ['rev-parse', 'main']));

});


test('旧版写的 status.url 在启动后换成流的地址', async t => {
  const dir = await fixture(t), state = await mkdtemp(join(tmpdir(), 'coda-git-state-')), h = host(t, state);
  t.after(() => rm(state, { recursive: true, force: true }));
  const first = new GitProvider(h.coda); await first.start();
  const id = await register(h, 'source', { path: dir });
  await first.stop();
  await h.coda.put({ kind: SOURCE, key: 'source' }, { spec: { name: 'source', path: dir },
    status: { ready: true, url: `/v1/plugins/git/services/repository/repos/${id}` } });
  const provider = new GitProvider(h.coda); t.after(() => provider.stop()); await provider.start();
  assert.deepEqual(get(h, id).status, { ready: true, url: address(id) });
});

// 让 `coda.serve` 登记出来的句柄撤回时拒绝一次。
function rejectingServe(coda, error) {
  const serve = coda.serve;
  let failed = false;
  coda.serve = async (...args) => {
    const served = await serve(...args);
    return { dispose: async () => { await served.dispose(); if (!failed) { failed = true; throw error; } } };
  };
}

test('停止：某个登记撤销失败，仍等到在途交换结束，再抛出这个失败', async t => {
  const dir = await fixture(t), h = host(t, join(dir, '.git', 'coda-state')), broken = new Error('撤下服务失败');
  rejectingServe(h.coda, broken);
  const provider = new GitProvider(h.coda); await provider.start();
  const id = await register(h, 'source', { path: dir });
  let release;
  provider.lookup = () => new Promise(resolve => { release = resolve; });
  const asked = h.served.stream({ kind: SOURCE, id }, 'transport',
    new Request('http://stream/info/refs?service=git-upload-pack', { headers: { 'git-protocol': 'version=2' } })).catch(() => {});
  while (!release) await new Promise(resolve => setImmediate(resolve));
  let stopped = false;
  const stopping = assert.rejects(provider.stop(), error => error === broken).then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false, '交换还没结束');
  release(null);
  await stopping;
  await asked;
});

test('启动失败、回收也失败：activate 抛出的仍是原来的错误', async t => {
  const dir = await fixture(t), h = host(t, join(dir, '.git', 'coda-state')), broken = new Error('宿主拒绝写登记处');
  rejectingServe(h.coda, new Error('撤下服务失败'));
  h.coda.put = async () => { throw broken; };
  const logged = []; t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  await assert.rejects(activate(h.coda), error => error === broken);
  assert.deepEqual(logged, ['[git] 启动失败后的回收出错：撤下服务失败']);
  await deactivate();
});

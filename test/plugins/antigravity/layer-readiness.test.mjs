import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { checkLayer, fileDigest } from '../../../plugins/antigravity/agent/layer.mjs';
import { activate, deactivate, openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { FILES_SERVER, fakeProject, forwardTo } from './fake-project-files.mjs';

const KIND = 'coda/agent-runtime@1';
const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'antigravity', agent: 'antigravity' } };

// A stand-in for the Layer artifact: a script answering `selfcheck` and the HVF start probe as told.
// The default `selfcheck` answers as a Layer from before the subcommand does.
async function artifact(t, { selfcheck = 'echo "layer: usage: layer guest -h | layer verify STATE_OR_AUDIT" >&2; exit 1', guest }) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-layer-ready-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'layer');
  await writeFile(path, `#!/bin/sh\ncase "$1" in\n  selfcheck) ${selfcheck};;\n  guest) ${guest};;\nesac\n`);
  await chmod(path, 0o755);
  return { path, sha256: await fileDigest(path), dir };
}

const NO_HVF = 'echo "layer: flag provided but not defined: -hardware" >&2; exit 125';

test('the Layer artifact is not ready when unset, missing, of another digest, without HVF, unsigned, or so its selfcheck reports', async t => {
  t.mock.method(console, 'error', () => {});
  assert.deepEqual(await checkLayer({ path: '', sha256: '' }), { ok: false, reason: '出借机未配置 Layer 制品的路径和 SHA-256' });
  const good = await artifact(t, { guest: 'exit 0' });
  assert.deepEqual(await checkLayer(good), { ok: true });
  assert.deepEqual(await checkLayer({ ...good, path: join(good.dir, 'gone') }), { ok: false, reason: '出借机缺少 Layer 制品' });
  assert.deepEqual(await checkLayer({ ...good, sha256: '0'.repeat(64) }), { ok: false, reason: '出借机的 Layer 制品摘要不符' });
  assert.deepEqual(await checkLayer(await artifact(t, { guest: NO_HVF })),
    { ok: false, reason: 'Layer 的 HVF 不可用' });
  assert.deepEqual(await checkLayer(await artifact(t, { guest: 'kill -9 $$' })),
    { ok: false, reason: 'Layer 制品签名无效或缺少 Hypervisor 授权' });
  // `layer selfcheck --json` decides whenever it reports, whatever the start probe would say.
  const report = hvf => `echo '${JSON.stringify({ schema: 'layer-selfcheck@1', engines: { go: { available: true }, hvf } })}'`;
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: report({ available: true }), guest: NO_HVF })), { ok: true });
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: report({ available: false, reason: 'entitlement-missing', detail: 'HV_DENIED' }), guest: 'exit 0' })),
    { ok: false, reason: 'Layer 制品缺少 Hypervisor 授权' });
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: report({ available: false, reason: 'not-built' }), guest: 'exit 0' })),
    { ok: false, reason: 'Layer 制品不含 HVF 引擎' });
  // A report with a failing exit is not overruled by a start probe that passes.
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: 'echo \'{"ok":false,"reason":"hvf"}\'; exit 1', guest: 'exit 0' })),
    { ok: false, reason: 'Layer 自检未通过' });
  // No report is not ready, whatever the probe says: a timeout, a crash, output that does not parse.
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: 'exec sleep 30', guest: 'exit 0' }), { selfcheckMs: 300 }),
    { ok: false, reason: 'Layer 自检超时' });
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: 'kill -SEGV $$', guest: 'exit 0' })), { ok: false, reason: 'Layer 自检没有给出报告' });
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: 'echo "not json"', guest: 'exit 0' })), { ok: false, reason: 'Layer 自检没有给出报告' });
  // A usage that names selfcheck is a Layer that has it, failing: no fallback.
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: 'echo "layer: usage: layer selfcheck [--json]" >&2; exit 1', guest: 'exit 0' })),
    { ok: false, reason: 'Layer 自检没有给出报告' });
  // The system kills an unsigned program before it can report (137).
  assert.deepEqual(await checkLayer(await artifact(t, { selfcheck: 'kill -9 $$', guest: 'exit 0' })),
    { ok: false, reason: 'Layer 制品未签名或签名已损坏' });
});

test('a real Layer build that lost its signature is not ready', { skip: !process.env.CODA_TEST_AGY_LAYER && 'CODA_TEST_AGY_LAYER 未设置' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-layer-unsigned-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'layer');
  await copyFile(process.env.CODA_TEST_AGY_LAYER, path);
  assert.deepEqual(await checkLayer({ path, sha256: await fileDigest(path) }), { ok: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('codesign', ['--remove-signature', path]);
  assert.deepEqual(await checkLayer({ path, sha256: await fileDigest(path) }), { ok: false, reason: 'Layer 制品未签名或签名已损坏' });
});

// The runtime record the plugin publishes, as its catalog probe first finds the Layer `settings` name.
async function published(t, settings) {
  t.mock.property(process, 'platform', 'darwin');
  t.mock.method(console, 'error', () => {});
  const state = await mkdtemp(join(tmpdir(), 'agy-layer-publish-'));
  const manifest = JSON.parse(await readFile(new URL('../../../plugins/antigravity/package.json', import.meta.url)));
  const host = createMockCoda({ plugin: { id: 'antigravity', state, protocols: manifest.contributes.protocols }, settings, records: [native] });
  t.after(async () => { await deactivate(); await host.close(); await rm(state, { recursive: true, force: true }); });
  const readiness = Promise.withResolvers();
  const coda = { ...host.coda, put: async (ref, body) => {
    if (ref.kind === KIND && body.spec.readiness?.catalog.state === 'error') readiness.resolve(body.spec.readiness);
    return host.coda.put(ref, body);
  } };
  await activate(coda, { launch: () => assert.fail('agy is not probed without a ready Layer') });
  return readiness.promise;
}

for (const [name, setup, reason] of [
  ['missing', async t => ({ ...await artifact(t, { guest: 'exit 0' }), path: '/nonexistent/layer' }), '出借机缺少 Layer 制品'],
  ['of another digest', async t => ({ ...await artifact(t, { guest: 'exit 0' }), sha256: 'f'.repeat(64) }), '出借机的 Layer 制品摘要不符'],
  ['without HVF', t => artifact(t, { guest: NO_HVF }), 'Layer 的 HVF 不可用'],
]) {
  test(`a Layer artifact ${name} is published as not ready, with the reason`, { timeout: 20000 }, async t => {
    const { path, sha256 } = await setup(t);
    const readiness = await published(t, { 'antigravity.layerPath': path, 'antigravity.layerSha256': sha256 });
    assert.deepEqual(readiness, { installed: false, published: true, credentials: { state: 'error' }, catalog: { state: 'error', reason } });
  });
}

// The project machine's side of a lent session, its provider's tools as the session's authorization lists them. One that names no
// provider, lists no reads, or lists a wait that takes no `timeout`, is told at initialize that its Coda needs updating; no Layer
// starts. One that lists no start of a process (safe mode hides it with the file changes) starts its Layer with no commands.
const only = ops => project => { project.tools = project.tools.filter(tool => ops.includes(tool.name.slice(7))); };
for (const [name, change, missing, commands] of [
  ['names no provider', () => ({ providerMcpNames: undefined }), /没有提供工作区文件与命令的提供方工具/],
  ['lists a wait without its timeout', project => { project.tools.find(tool => tool.name === 'files__wait').inputSchema.properties = { process: {} }; },
    /提供方工具缺少 files__wait\.timeout/],
  ['lists no reads', only(['create', 'commit', 'spawn', 'wait']), /提供方工具缺少 files__stat、files__readdir、files__read/],
  ['lists what safe mode lists, no start of a process', only(['stat', 'readdir', 'read', 'write', 'output', 'close', 'wait', 'signal']), null, false],
  ['lists only the reads', only(['stat', 'readdir', 'read']), null, false],
  ['lists them all', () => {}, null, true],
]) {
  test(`a lent session whose project machine ${name} ${missing ? 'fails at initialize, before any Layer' : `starts its Layer ${commands ? 'with' : 'without'} commands`}`, async t => {
    const project = await fakeProject(t);
    const coda = { friendMcpNames: [], providerMcpNames: [FILES_SERVER], ...change(project) };
    const directory = await mkdtemp(join(tmpdir(), 'agy-provider-ready-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const stop = new AbortController();
    let launched;
    const native = await openRun({ directory, stop, signal: stop.signal, core: true, layer: true, forward: forwardTo(project.url),
      executable: async () => process.execPath, launch: async run => { launched = run; throw new Error('no Layer here'); } });
    t.after(async () => { stop.abort(); await native.done; });
    const initialized = native.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda } } });
    if (!missing) {
      await assert.rejects(initialized, /no Layer here/);
      assert.equal(launched?.commands, commands);
      return;
    }
    await assert.rejects(initialized, error => {
      assert.equal(error.rpcCode, -32603);
      assert.match(error.message, /^项目机的 Coda 需要更新：/);
      assert.match(error.message, missing);
      assert.deepEqual(error.failure, { code: 'invalid_state', effects: 'none' });
      return true;
    });
    assert.equal(launched, undefined);
    assert.deepEqual(project.calls, []);
  });
}

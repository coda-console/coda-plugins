// The project machine's workspace as a lent agy sees it, for real (layer-fixture.mjs): its files through the mount, agy's
// working directory its root. The project machine is fake-project-files.mjs, or, with CODA_TEST_CODA_BACKEND (a coda checkout's
// `backend` at 9594e20 or later, its packages installed), the backend's own callback handling over a real checkout.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { filesProvider } from '../../../plugins/antigravity/agent/files-provider.mjs';
import { fileDigest } from '../../../plugins/antigravity/agent/layer.mjs';
import { FILES_SERVER, fakeProject, forwardTo } from './fake-project-files.mjs';
import { BACKEND, LAYER, WS, edit, exec, lend, read, skip } from './layer-fixture.mjs';

const NOTES = 'line one\nthe word BEFORE stays here\nline three\n';

const failed = response => typeof response.error === 'string' && response.error.length > 0;

test('agy reads and edits workspace files with its own tools; a concurrent change, the safe mode and a revocation fail its writes', { skip, timeout: 300_000 }, async t => {
  const project = await fakeProject(t, { 'notes.txt': NOTES, 'src/a.js': 'a\n' });
  project.turn = false;
  const session = await lend(t, { callback: project.url, turn: on => { project.turn = on; }, scripts: {
    READ: [read('notes.txt'), read('src/a.js')],
    EDIT: [edit('notes.txt', 'BEFORE', 'AFTER')],
    CONFLICT: [edit('notes.txt', 'AFTER', 'AGAIN')],
    SAFE: [edit('notes.txt', 'AFTER', 'SAFE')],
    REVOKED: [read('notes.txt'), edit('notes.txt', 'line one', 'line 1')],
  } });

  const [notes, script] = await session.prompt('READ');
  assert.match(notes.output, /the word BEFORE stays here/);
  assert.match(script.output, /1: a/);

  const before = project.calls.length;
  const [edited] = await session.prompt('EDIT');
  assert.match(edited.output, /Made 1 replacement/);
  assert.equal(project.content('notes.txt'), NOTES.replace('BEFORE', 'AFTER'));
  assert.ok(project.calls.slice(before).some(call => call.op === 'commit' && call.path === 'notes.txt'), JSON.stringify(project.calls.slice(before)));

  // Another writer changes the file as agy's commit is on its way: agy's write fails, the other's stays.
  project.hold = op => { if (op === 'commit') { project.hold = async () => {}; project.change('notes.txt', 'another writer\n'); } };
  const [conflicted] = await session.prompt('CONFLICT');
  assert.ok(failed(conflicted), JSON.stringify(conflicted));
  assert.equal(project.content('notes.txt'), 'another writer\n');
  project.change('notes.txt', NOTES.replace('BEFORE', 'AFTER'));

  project.setMode('safe');
  const safeFrom = project.calls.length;
  const [safe] = await session.prompt('SAFE');
  assert.ok(failed(safe), JSON.stringify(safe));
  assert.equal(project.content('notes.txt'), NOTES.replace('BEFORE', 'AFTER'));
  assert.ok(!project.calls.slice(safeFrom).some(call => call.op === 'commit'), JSON.stringify(project.calls.slice(safeFrom)));

  project.setMode('full');
  project.revoke();
  const [unread, unwritten] = await session.prompt('REVOKED');
  assert.ok(failed(unread) && failed(unwritten), JSON.stringify([unread, unwritten]));
  assert.equal(project.content('notes.txt'), NOTES.replace('BEFORE', 'AFTER'));

  const { report, mount: events } = await session.audit();
  assert.deepEqual([report.status, report.mode], ['success', 'arm64-hvf-v1']);
  const results = op => events.filter(event => event.op === op && event.target === 'notes.txt').map(event => event.result);
  assert.ok(results('mount-commit').includes('allow') && results('mount-commit').includes('conflict'), JSON.stringify(events));
  // The conflict as EBUSY on close, the safe mode as EROFS on open, the revocation as ESTALE: errnos as the project machine gave them.
  assert.ok(results('mount-close').includes('e16'), JSON.stringify(events));
  assert.ok(results('mount-open').includes('e30'), JSON.stringify(events));
  assert.ok(results('mount-stat').includes('e70'), JSON.stringify(events));
  t.diagnostic(`mount 审计：${JSON.stringify(Object.entries(Object.groupBy(events, event => `${event.op} ${event.result}`)).map(([key, list]) => `${key}×${list.length}`))}`);
});

// agy's working directory is the mount's root: each turn it looks there for its context files (at the provider, each look a
// guest thread blocked on it, which the Layer no longer counts against its live threads), and finds the project's.
test('agy works in the mount\'s root: it reads the project\'s context file and goes on to read, edit and commit', { skip, timeout: 300_000 }, async t => {
  const project = await fakeProject(t, { 'notes.txt': NOTES, 'AGENTS.md': 'Project notes for agents.\n' });
  const session = await lend(t, { callback: project.url, scripts: { TURN: [read('notes.txt'), edit('notes.txt', 'BEFORE', 'AFTER')] } });
  const [notes, edited] = await session.prompt('TURN');
  assert.match(notes.output, /the word BEFORE stays here/);
  assert.match(edited.output, /Made 1 replacement/);
  assert.equal(project.content('notes.txt'), NOTES.replace('BEFORE', 'AFTER'));
  const looked = project.calls.filter(call => call.op !== 'commit' && call.path !== 'notes.txt').map(call => `${call.op} ${call.path}`);
  assert.ok(looked.includes('stat GEMINI.md') && looked.includes('read AGENTS.md'), JSON.stringify(looked));
  const { report, mount } = await session.audit();
  assert.equal(report.status, 'success');
  assert.ok(mount.some(event => event.op === 'mount-commit' && event.target === 'notes.txt' && event.result === 'allow'), JSON.stringify(mount));
});

// A guest listing the mount with /bin/ls: agy 1.5 has no tool of its own that lists a directory (its commands run at the project
// machine, not through the mount), so the readdir pages go through the same Layer mount, provider and callback with the system's
// `ls` as the guest.
test('a directory of the workspace is listed in pages through the mount', { skip, timeout: 60_000 }, async t => {
  const names = Array.from({ length: 1500 }, (_, i) => `f${String(i).padStart(4, '0')}.txt`);
  const project = await fakeProject(t, Object.fromEntries(names.map(name => [`src/${name}`, ''])));
  const dir = await mkdtemp('/tmp/agy-ls-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const provider = await filesProvider(join(dir, 'p'), FILES_SERVER, forwardTo(project.url));
  t.after(() => provider.close());
  const ls = '/bin/ls', policy = join(dir, 'policy.json');
  await writeFile(policy, JSON.stringify({ guest: { argv: [ls, '-1', `${WS}/src`], sha256: await fileDigest(ls), random: true,
    hardware: { calls: 1_000_000, exits: 1_000_000 }, mount: { path: WS, provider: 'workspace' } }, directories: ['ws'] }));
  const { stdout } = await exec(LAYER, ['guest', '-hardware', '-policy', policy, '-state', join(dir, 'state'), '-timeout', '30s',
    '-provider', `workspace=${provider.path}`], { maxBuffer: 1024 * 1024 });
  assert.deepEqual(stdout.trim().split('\n'), names);
  const pages = project.calls.filter(call => call.op === 'readdir' && call.path === 'src');
  assert.ok(pages.length > 1, JSON.stringify(pages.map(page => page.cookie)));
  assert.equal(JSON.parse((await exec(LAYER, ['verify', join(dir, 'state')])).stdout).status, 'success');
});

// The backend's own handling of the callback (isolated-adapter.mjs isolatedCallback over remote-mcp.mjs openRemoteMcp), as the
// project machine runs it, over a real checkout: the two sides of the contract met without a stand-in.
test('against the backend\'s own file callbacks: agy reads, edits and commits a file of a real checkout', {
  skip: skip || (!BACKEND && 'CODA_TEST_CODA_BACKEND 未设置（coda 仓 9594e20 起的 backend 目录，已装依赖）'), timeout: 300_000 }, async t => {
  const { openRemoteMcp, FILES_SERVER: named } = await import(join(BACKEND, 'src/components/session-config/remote-mcp.mjs'));
  const { isolatedCallback } = await import(join(BACKEND, 'src/components/session-config/isolated-adapter.mjs'));
  assert.equal(named, FILES_SERVER);
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'agy-backend-files-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'checkout');
  await mkdir(checkout);
  await writeFile(join(checkout, 'notes.txt'), NOTES);
  const modes = ['safe', 'manual', 'auto', 'full'];
  const state = { active: true, checkout, participant: 'p', connectionGeneration: 'g', epoch: 0, selected: 'full',
    parent: modes, policy: modes, grant: modes, supported: modes, allows: () => true };
  const bridge = await openRemoteMcp({ binding: { mode: 'remote-mcp' }, participant: 'p', connectionGeneration: 'g', checkout, current: () => state });
  t.after(() => bridge.close());
  let turn = false;
  const calls = [];
  const server = createServer(async (request, response) => {
    const body = await text(request), server = request.url.split('/').pop();
    calls.push(JSON.parse(body).params?.name);
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    const answer = await isolatedCallback({ method: 'POST', body, server }, bridge, stop.signal, () => turn);
    response.writeHead(answer.status, answer.headers).end(answer.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const session = await lend(t, { callback: `http://127.0.0.1:${server.address().port}/callback`, turn: on => { turn = on; }, scripts: {
    READ: [read('notes.txt')], EDIT: [edit('notes.txt', 'BEFORE', 'AFTER')],
  } });
  assert.match((await session.prompt('READ'))[0].output, /the word BEFORE stays here/);
  assert.match((await session.prompt('EDIT'))[0].output, /Made 1 replacement/);
  assert.equal(await readFile(join(checkout, 'notes.txt'), 'utf8'), NOTES.replace('BEFORE', 'AFTER'));
  assert.ok(calls.includes('files__read') && calls.includes('files__commit'), JSON.stringify(calls));
  const { report } = await session.audit();
  assert.equal(report.status, 'success');
});

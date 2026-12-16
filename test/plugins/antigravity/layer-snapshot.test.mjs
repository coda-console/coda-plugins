// An idle lent session saved to disk and restored by the next connection (agent/snapshot.mjs), for real: the original agy in a
// real Layer (layer-fixture.mjs's CODA_TEST_AGY_LAYER, whose build also has the pure Go engine), its model a local fake that
// answers from the history it is sent; no model request leaves the machine, no keychain is read (the launcher key is the one
// the adapter makes in the session's directory). Saving runs on the pure Go engine with no workspace mount (the Layer saves
// nothing else yet); the lending configuration (HVF, mount) is let go as before, the reason logged. The control protocol
// steps that fail are driven against a fake control socket.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { fileDigest, startLayer } from '../../../plugins/antigravity/agent/layer.mjs';
import { suspend } from '../../../plugins/antigravity/agent/snapshot.mjs';
import { openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { registerRuntime } from '../../../plugins/antigravity/isolated-runtime.mjs';
import { FILES_SERVER, fakeProject, forwardTo } from './fake-project-files.mjs';
import { standIn } from './stand-in-launch.mjs';
import { AGY, BACKEND, LAYER, exec, skip } from './layer-fixture.mjs';

const MODEL = 'model.layer.test:8080';
const ASK = 'What was the code word I asked you to remember? Reply with the code word only.';
const CODE = /layer-code-[0-9a-f]{24}/g;
const NOTICE = 'server restart';
const remember = code => `Remember the code word ${code}. Reply with exactly OK and nothing else.`;

// Gemini API key mode answered here, from the history each request carries (never from memory): the question for the code
// word, in what the user said since the model last spoke (a cold resume adds its notice after the question), gets the one
// code word earlier in the conversation; anything else, OK. Every request body is kept.
async function codeModel(t) {
  const bodies = [];
  const server = createHttp(async (request, response) => {
    const body = JSON.parse(await text(request));
    bodies.push(body);
    const contents = body.contents ?? [];
    const turn = contents.findLastIndex(content => content.role === 'model') + 1;
    const codes = [...new Set(JSON.stringify(contents.slice(0, turn)).match(CODE) ?? [])];
    const said = JSON.stringify(contents.slice(turn)).includes(ASK) ? (codes.length === 1 ? codes[0] : 'NO-SINGLE-CODE') : 'OK';
    const answer = { candidates: [{ content: { role: 'model', parts: [{ text: said }] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'fake' };
    const url = new URL(request.url, 'http://fake');
    if (url.searchParams.get('alt') === 'sse') return response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(url.pathname.endsWith('streamGenerateContent') ? [answer] : answer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: server.address().port, bodies };
}

async function profileFor(t, model, { go }) {
  const roots = join(await mkdtemp(join(tmpdir(), 'agy-snapshot-roots-')), 'roots.pem');
  await writeFile(roots, '');
  t.after(() => rm(join(roots, '..'), { recursive: true, force: true }));
  return { ...go ? { steps: 6_000_000_000 } : {}, settings: { modelProvider: 'gemini' }, tlsRoots: roots,
    env: [`GEMINI_API_KEY=fake-${randomBytes(8).toString('hex')}`, `GOOGLE_GEMINI_BASE_URL=http://${MODEL}/gemini`],
    tcp: { [MODEL]: `127.0.0.1:${model.port}` } };
}

// What the adapter logs (console.error), kept.
function logs(t) {
  const lines = [];
  t.mock.method(console, 'error', (...args) => { lines.push(args.join(' ')); });
  t.after(() => { if (lines.length) t.diagnostic(lines.join('\n')); });
  return lines;
}

// The lent session's private directory as the isolated runtime names it, and its two clean-ups: the session's end (`forget`
// from Core) and the friend's grant revoked (`forget-isolated` from Friends).
async function isolated(t) {
  const manifest = JSON.parse(await readFile(new URL('../../../plugins/antigravity/package.json', import.meta.url)));
  const kind = 'coda/agent-runtime@1';
  const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
  const protocol = { name: kind, operations: { forget: { input: { type: 'object', properties: { participant: uuid }, required: ['participant'], additionalProperties: false },
    result: { type: 'object', additionalProperties: false } } } };
  const state = await mkdtemp(join(tmpdir(), 'agy-snapshot-state-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const host = createMockCoda({ plugin: { id: 'antigravity', state, protocols: [protocol, ...manifest.contributes.protocols] } });
  host.coda.isolated = { async stop() {} };
  const dispose = await registerRuntime(host.coda, { agent: 'antigravity', title: 'Antigravity' });
  t.after(async () => { dispose(); await host.close(); });
  const [{ id }] = await host.coda.list(kind);
  const participant = randomUUID(), core = randomUUID(), friend = { machine: 'ed25519:' + randomBytes(32).toString('hex') };
  const under = scope => join(state, 'isolated-sessions', createHash('sha256').update(JSON.stringify(scope)).digest('hex'), participant);
  return {
    core: under(['core', core, id]),
    friend: under(['friend', null, friend.machine, id]),
    forget: () => host.call({ kind, id }, 'forget', { participant }, { caller: { machine: core, plugin: 'coda' } }),
    revoke: () => host.call({ kind: 'antigravity/friend-runtime@1', id: randomUUID() }, 'forget-isolated', { runtime: id, participant, peer: friend },
      { caller: { machine: TEST_OWNER, plugin: 'friends' } }),
  };
}

// One connection to the lent session in `directory`, as the Core entry drives openRun. `writes`: the ACP methods the adapter
// wrote to the Layer (agy); `launches`: the arguments of each Layer it started and its exit; `stray`: answers to no request of
// the connection's. With `project`, the project machine offers its files (a mount); without, the session has none (the run
// skips the provider check, as a catalog run does).
async function connect(t, { directory, layer, profile, project }) {
  const stop = new AbortController(), writes = [], launches = [], updates = [], stray = [];
  const spawnLayer = (path, args, options) => {
    const child = spawn(path, args, options);
    launches.push({ args, descriptors: options.stdio.length, detached: options.detached,
      exited: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...rest) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) writes.push(JSON.parse(line).method);
      return write(chunk, ...rest);
    };
    return child;
  };
  const native = await openRun({ directory, stop, signal: stop.signal, catalog: !project,
    forward: project ? forwardTo(project.url) : () => ({ status: 403, body: '' }), executable: async () => AGY,
    launch: (run, options) => startLayer(run, { ...options, layer, login: async () => '{}', profile, spawnLayer }) });
  const asked = new Map();
  const pump = (async () => {
    for await (const message of native.output) {
      if (message.method === 'session/update') updates.push(message.params.update);
      else if (!message.method && asked.has(message.id)) asked.get(message.id).resolve(message);
      else if (!message.method) stray.push(message);
    }
  })();
  let id = 0;
  const ask = (method, params) => {
    const waiting = Promise.withResolvers();
    asked.set(++id, waiting);
    native.send({ jsonrpc: '2.0', id, method, params }).catch(error => waiting.resolve({ error: { message: error.message } }));
    return waiting.promise;
  };
  const result = message => { assert.ok(message.result, JSON.stringify(message.error)); return message.result; };
  // The connection leaves, as Core lets an idle one go: the session's Layer saved or ended, the run done.
  const close = async () => { stop.abort(); await native.done; await pump.catch(() => {}); };
  t.after(close);
  return {
    writes, launches, stray, close,
    // The connection at rest: its Layer saves the session and exits as suspended (75).
    async rests() { assert.deepEqual(await launches.at(-1).exited, { code: 75, signal: null }); },
    initialize: async () => result(await ask('initialize', { protocolVersion: 1, clientCapabilities: {},
      _meta: { coda: { friendMcpNames: [], ...project ? { providerMcpNames: [FILES_SERVER] } : {} } } })),
    open: async () => result(await ask('session/new', { cwd: '/project', mcpServers: [] })).sessionId,
    load: async sessionId => result(await ask('session/load', { sessionId, cwd: '/project', mcpServers: [] })),
    // One turn: its reply text.
    async prompt(sessionId, said) {
      const from = updates.length;
      assert.equal(result(await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: said }] })).stopReason, 'end_turn');
      return updates.slice(from).filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content.text).join('').trim();
    },
  };
}

// agy's transcript of the session once it has the reply to the second turn (`code` after the question) and has stopped growing
// (agy writes it after the turn ends); a transcript missing, or without that reply within 30 s, fails.
async function secondTurn(directory, sessionId, code) {
  const file = join(directory, 'home/.gemini/antigravity-cli/brain', sessionId, '.system_generated/logs/transcript.jsonl');
  let last, stable = 0;
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await delay(200)) {
    const record = await readFile(file, 'utf8').catch(() => null);
    const asked = record?.lastIndexOf(ASK) ?? -1;
    stable = asked >= 0 && record.indexOf(code, asked) > asked && record === last ? stable + 1 : 0;
    if (stable === 5) return record;
    last = record;
  }
  assert.fail(`${file} 没有第二轮回复的完整记录：${last === null ? '文件不存在' : '没有回复或仍在写入'}`);
}
const saved = async directory => JSON.parse(await readFile(join(directory, 'snapshots', 'saved.json'), 'utf8'));
const until = async (check, ms) => {
  for (const deadline = Date.now() + ms; !(await check()); await delay(50)) assert.ok(Date.now() < deadline, `${ms} ms 内未达成`);
};
// `saved.json` once the save of `generation` is published: the file there and of that generation, within 15 s (the Layer exits on
// the dump's commit, the adapter writes the file after).
async function savedAt(directory, generation) {
  let found;
  await until(async () => (found = await saved(directory).catch(() => null))?.generation === generation, 15_000);
  return found;
}
const snapshots = async directory => (await readdir(join(directory, 'snapshots'))).filter(name => name.endsWith('.snap'));
const mode = async path => (await stat(path)).mode & 0o777;
const control = launch => launch.args.includes('-control') || launch.args.includes('-snapshot-key') || launch.args.includes('-generation');

test('pure Go Layer: an idle session is saved, the next connection restores it with no restart notice and initialize answered by the adapter; an older generation falls back to a cold start; the session end clears it all',
  { skip, timeout: 900_000 }, async t => {
    const logged = logs(t);
    const model = await codeModel(t);
    const profile = await profileFor(t, model, { go: true });
    const where = await isolated(t), directory = where.core;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const layer = { path: LAYER, sha256: await fileDigest(LAYER), snapshot: true };
    const store = join(directory, 'snapshots');
    const code = `layer-code-${randomBytes(12).toString('hex')}`;

    // First connection: agy starts cold, is told the code word, and is saved as the connection leaves.
    let link = await connect(t, { directory, layer, profile });
    const first = await link.initialize();
    assert.ok(link.writes.includes('initialize'));
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    await link.rests();
    await link.close();
    assert.ok(link.launches.every(launch => control(launch) && launch.descriptors === 4 && !launch.detached), JSON.stringify(link.launches));
    const one = await saved(directory);
    assert.equal(one.generation, 1);
    assert.deepEqual(await snapshots(directory), [one.snapshot]);
    assert.equal(await mode(store), 0o700);
    assert.equal(await mode(join(store, 'key')), 0o600);
    assert.equal((await readFile(join(store, 'key'))).length, 32);
    assert.match(logged.join('\n'), /已空闲存盘（代次 1/);
    // Kept aside, to be put back as an older generation later.
    const aside = await mkdtemp(join(tmpdir(), 'agy-snapshot-aside-'));
    t.after(() => rm(aside, { recursive: true, force: true }));
    await copyFile(join(store, one.snapshot), join(aside, one.snapshot));
    await copyFile(join(store, 'saved.json'), join(aside, 'saved.json'));

    // Second connection: the Layer restores agy; its initialize is answered as agy answered the first, and agy is not asked.
    const asked = model.bodies.length;
    link = await connect(t, { directory, layer, profile });
    assert.deepEqual(await link.initialize(), first);
    assert.ok(link.launches.length === 1 && link.launches[0].args.includes('-restore'), JSON.stringify(link.launches));
    await link.load(sessionId);
    assert.equal(await link.prompt(sessionId, ASK), code, 'the second turn has the first turn in its context');
    assert.ok(!link.writes.includes('initialize'), JSON.stringify(link.writes));
    assert.deepEqual(link.writes.filter(Boolean), ['session/resume', 'session/prompt']);
    assert.ok(!JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'no restart notice to the model');
    assert.ok(!(await secondTurn(directory, sessionId, code)).toLowerCase().includes(NOTICE), 'no restart notice in the transcript');
    // The snapshot taken by the restore went as it was taken.
    assert.ok(!existsSync(join(store, one.snapshot)));
    await link.rests();
    await link.close();
    const two = await saved(directory);
    assert.equal(two.generation, 2);
    assert.deepEqual(await snapshots(directory), [two.snapshot], 'only the newest snapshot is kept');

    // An older generation put back: the Layer refuses it, the snapshot goes, agy starts cold and the session goes on.
    await copyFile(join(aside, one.snapshot), join(store, one.snapshot));
    await copyFile(join(aside, 'saved.json'), join(store, 'saved.json'));
    link = await connect(t, { directory, layer, profile });
    await link.initialize();
    assert.ok(link.writes.includes('initialize'), 'cold: agy is initialized');
    assert.equal(link.launches.length, 2);
    await link.load(sessionId);
    assert.equal(await link.prompt(sessionId, ASK), code);
    assert.match(logged.join('\n'), /快照未能恢复，改为冷恢复：Layer 以 \d+ 退出：.+/);
    assert.ok(!existsSync(join(store, one.snapshot)) && !existsSync(join(store, two.snapshot)), 'the refused chain is gone');
    await link.rests();
    await link.close();
    assert.equal((await saved(directory)).generation, 1, 'a new chain from the cold start');

    // The session ends: its snapshot, generation record and key go with its directory.
    assert.deepEqual(await where.forget(), {});
    assert.ok(!existsSync(store) && !existsSync(directory));
  });

test('pure Go Layer: a damaged snapshot falls back to a cold start, and a revoked grant clears snapshot and key',
  { skip, timeout: 600_000 }, async t => {
    const logged = logs(t);
    const model = await codeModel(t);
    const profile = await profileFor(t, model, { go: true });
    const where = await isolated(t), directory = where.friend;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const layer = { path: LAYER, sha256: await fileDigest(LAYER), snapshot: true };
    const code = `layer-code-${randomBytes(12).toString('hex')}`;

    let link = await connect(t, { directory, layer, profile });
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    await link.rests();
    await link.close();
    const { snapshot } = await saved(directory);
    const file = join(directory, 'snapshots', snapshot), bytes = await readFile(file);
    bytes[bytes.length >> 1] ^= 0xff;
    await writeFile(file, bytes);

    link = await connect(t, { directory, layer, profile });
    await link.initialize();
    assert.ok(link.writes.includes('initialize'));
    await link.load(sessionId);
    assert.equal(await link.prompt(sessionId, ASK), code);
    assert.match(logged.join('\n'), /快照未能恢复，改为冷恢复/);
    assert.ok(!existsSync(file));
    await link.rests();
    await link.close();
    assert.ok(existsSync(join(directory, 'snapshots', 'key')) && (await snapshots(directory)).length === 1);

    assert.deepEqual(await where.revoke(), {});
    assert.ok(!existsSync(join(directory, 'snapshots')) && !existsSync(directory));
  });

test('pure Go Layer with idle saving off: no control socket, key or snapshot, and the next connection starts agy cold as before',
  { skip, timeout: 600_000 }, async t => {
    logs(t);
    const model = await codeModel(t);
    const profile = await profileFor(t, model, { go: true });
    const directory = join(await mkdtemp(join(tmpdir(), 'agy-snapshot-off-')), 'run');
    t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
    const layer = { path: LAYER, sha256: await fileDigest(LAYER), snapshot: false };
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    let link = await connect(t, { directory, layer, profile });
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    await link.close();
    assert.ok(link.launches.every(launch => !control(launch) && launch.descriptors === 3 && launch.detached), JSON.stringify(link.launches));
    assert.ok(!existsSync(join(directory, 'snapshots')));

    link = await connect(t, { directory, layer, profile });
    await link.initialize();
    await link.load(sessionId);
    assert.deepEqual(link.writes.filter(Boolean), ['initialize', 'session/resume']);
    const asked = model.bodies.length;
    assert.equal(await link.prompt(sessionId, ASK), code);
    assert.ok(JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'a cold resume tells the model of a restart');
    await link.close();
    assert.ok(!link.launches.some(control) && !existsSync(join(directory, 'snapshots')));
  });

test('pure Go Layer: a restore that cannot go ahead (key deleted, key unreadable, saved.json damaged, audit unreadable as it is polled) starts agy cold and leaves a clean store',
  { skip, timeout: 900_000 }, async t => {
    const logged = logs(t);
    const model = await codeModel(t);
    const profile = await profileFor(t, model, { go: true });
    const directory = join(await mkdtemp(join(tmpdir(), 'agy-snapshot-broken-')), 'run');
    t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
    const layer = { path: LAYER, sha256: await fileDigest(LAYER), snapshot: true };
    const store = join(directory, 'snapshots'), key = join(store, 'key');
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    let link = await connect(t, { directory, layer, profile });
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    await link.rests();
    await link.close();

    for (const [name, reason, launched, broken] of [
      ['the key deleted', /ENOENT.*snapshots\/key/, 1, () => rm(key)],
      ['the key unreadable', /EACCES.*snapshots\/key/, 1, () => chmod(key, 0)],
      ['saved.json damaged', /saved\.json 无效/, 1, () => writeFile(join(store, 'saved.json'), '{"session":')],
      ['the audit unreadable', /EACCES.*audit\.jsonl/, 2, ({ session }) => chmod(join(directory, 'layer', session, 'state', 'audit.jsonl'), 0)],
    ]) {
      const before = await saved(directory), oldKey = await readFile(key), from = logged.length;
      await broken(before);
      link = await connect(t, { directory, layer, profile });
      await link.initialize();
      assert.ok(link.writes.includes('initialize'), `${name}: agy started cold`);
      assert.equal(link.launches.length, launched, name);
      assert.ok(!link.launches.at(-1).args.includes('-restore'), name);
      assert.match(logged.slice(from).join('\n'), new RegExp(`快照未能恢复，改为冷恢复：.*${reason.source}`), name);
      // Nothing of the snapshot that failed is left for the next connection to read: a new key, no snapshot, no saved.json.
      assert.deepEqual((await readdir(store)).filter(file => file !== 'key' && file !== 'generation'), [], name);
      assert.notDeepEqual(await readFile(key), oldKey, name);
      assert.equal(await mode(key), 0o600, name);
      await link.load(sessionId);
      await link.rests();
      await link.close();
      assert.equal((await saved(directory)).generation, 1, `${name}: a new chain saved`);
    }
    // The last of them is restored, and the session has its first turn still.
    link = await connect(t, { directory, layer, profile });
    await link.initialize();
    assert.ok(!link.writes.includes('initialize') && link.launches[0].args.includes('-restore'));
    await link.load(sessionId);
    assert.equal(await link.prompt(sessionId, ASK), code);
    await link.close();
  });

test('HVF Layer with the workspace mount (the lending configuration): the session is not saved, the reason is logged, and the next connection starts cold',
  { skip, timeout: 600_000 }, async t => {
    const logged = logs(t);
    const model = await codeModel(t);
    const profile = await profileFor(t, model, { go: false });
    const project = await fakeProject(t, { 'notes.txt': 'notes\n' });
    const directory = join(await mkdtemp(join(tmpdir(), 'agy-snapshot-hvf-')), 'run');
    t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
    const layer = { path: LAYER, sha256: await fileDigest(LAYER), snapshot: true };
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    let link = await connect(t, { directory, layer, profile, project });
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    await link.close();
    assert.ok(link.launches.every(launch => launch.args.includes('-hardware') && launch.args.includes('-provider') && !control(launch)));
    assert.match(logged.join('\n'), /空闲存盘未进行，按冷恢复结束 Layer：Layer 不接受 -hardware 与快照参数同用/);
    assert.ok(!existsSync(join(directory, 'snapshots')));

    link = await connect(t, { directory, layer, profile, project });
    await link.initialize();
    assert.ok(link.writes.includes('initialize'));
    const asked = model.bodies.length;
    await link.load(sessionId);
    assert.equal(await link.prompt(sessionId, ASK), code);
    assert.ok(JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'a cold resume tells the model of a restart');
    await link.close();
  });

// A fake Layer control socket answering each op as `answers` says (ok by default, null: never), the ops it was asked kept.
async function fakeControl(t, answers) {
  const dir = await mkdtemp('/tmp/agy-ctl-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ops = [], sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    let buffered = '';
    socket.setEncoding('utf8').on('data', chunk => {
      buffered += chunk;
      for (let end; (end = buffered.indexOf('\n')) >= 0;) {
        const { op } = JSON.parse(buffered.slice(0, end));
        buffered = buffered.slice(end + 1);
        ops.push(op);
        const answer = Object.hasOwn(answers, op) ? answers[op] : { ok: true };
        if (answer) socket.write(JSON.stringify(answer) + '\n');
      }
    });
  });
  await new Promise(resolve => server.listen(join(dir, 'k'), resolve));
  // A connection a test left waiting would hold the close.
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return { path: join(dir, 'k'), ops, dir };
}

const saveable = { ok: true, inventory: { saveable: true, blockers: [] } };
const blocked = { ok: true, inventory: { saveable: false, blockers: ['tcp connection 2 awaits a reply'] } };

for (const [name, answers, asked, ends, reason] of [
  ['the pause is refused', { pause: { ok: false, reason: 'thread 1 waits in place' } }, ['pause'], false, /Layer 照常运行：暂停未成：thread 1 waits in place/],
  ['the inventory finds a blocker', { inventory: blocked }, ['pause', 'inventory', 'resume'], false, /Layer 照常运行：盘点有阻挡项：tcp connection 2 awaits a reply/],
  ['the dump is refused', { inventory: saveable, dump: { ok: false, reason: 'a child process runs' } },
    ['pause', 'inventory', 'dump', 'resume'], false, /Layer 照常运行：存盘被拒：a child process runs/],
  ['the resume after a blocker is not answered', { inventory: blocked, resume: null }, ['pause', 'inventory', 'resume'], true,
    /结束 Layer，下一请求冷启动：盘点有阻挡项：tcp connection 2 awaits a reply/],
  ['the pause is not answered', { pause: null }, ['pause'], true, /结束 Layer，下一请求冷启动：控制通道 500 毫秒内没有应答完/],
]) test(`suspend: ${name}: ${ends ? 'the Layer, maybe left paused, is ended' : 'the guest runs on'}, the reason logged`, { timeout: 10_000 }, async t => {
  const logged = logs(t);
  const layer = await fakeControl(t, answers);
  const store = join(layer.dir, 'snapshots'), killed = [];
  await mkdir(store);
  const began = Date.now();
  assert.equal(await suspend({ control: layer.path, initialized: {}, session: 's', child: { kill: signal => killed.push(signal) } }, store, 500), ends);
  assert.ok(Date.now() - began < 1500);
  assert.deepEqual(layer.ops, asked);
  assert.deepEqual(killed, ends ? ['SIGTERM'] : []);
  assert.match(logged.join('\n'), new RegExp(`空闲存盘未成，${reason.source}`));
  assert.deepEqual(await readdir(store), []);
});

test('pure Go Layer: a connection at rest is saved before it is let go, and its next request brings agy back in the same process (restored, or cold with its session reopened when the snapshot is damaged)',
  { skip, timeout: 600_000 }, async t => {
    const logged = logs(t);
    const model = await codeModel(t);
    const profile = await profileFor(t, model, { go: true });
    const directory = join(await mkdtemp(join(tmpdir(), 'agy-snapshot-wake-')), 'run');
    t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
    const layer = { path: LAYER, sha256: await fileDigest(LAYER), snapshot: true };
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    const link = await connect(t, { directory, layer, profile });
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    await link.rests();
    await savedAt(directory, 1);

    // The next prompt on the same connection: the Layer restores the session, agy is asked nothing but the prompt.
    let writes = link.writes.length, asked = model.bodies.length;
    assert.equal(await link.prompt(sessionId, ASK), code);
    assert.equal(link.launches.length, 2);
    assert.ok(link.launches[1].args.includes('-restore'));
    assert.deepEqual(link.writes.slice(writes).filter(Boolean), ['session/prompt']);
    assert.ok(!JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'no restart notice to the model');
    await link.rests();
    const two = await savedAt(directory, 2);

    // A damaged snapshot: agy starts cold in a new Layer and the adapter reopens its session before the prompt goes on.
    const file = join(directory, 'snapshots', two.snapshot), bytes = await readFile(file);
    bytes[bytes.length >> 1] ^= 0xff;
    await writeFile(file, bytes);
    writes = link.writes.length;
    asked = model.bodies.length;
    assert.equal(await link.prompt(sessionId, ASK), code);
    assert.equal(link.launches.length, 4);
    assert.ok(link.launches[2].args.includes('-restore') && !link.launches[3].args.includes('-restore'));
    assert.deepEqual(link.writes.slice(writes).filter(Boolean), ['initialize', 'session/resume', 'session/prompt']);
    assert.ok(JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'cold: agy tells the model of a restart');
    assert.match(logged.join('\n'), /快照未能恢复，改为冷恢复：Layer 以 125 退出/);
    assert.deepEqual(link.stray, [], 'the answers to the adapter\'s own requests go no further');
    await link.rests();
    await link.close();
  });

// A connection whose Layers are stand-ins (generations-agent.mjs) through openRun: the first `good`, each next one woken as `plan`
// says ([mode, restored]); a save has the Layer exit while its output stays open `lingerMs` longer. `layers`: each Layer's
// child, with when it was started and when its output ended.
async function generations(t, plan, lingerMs) {
  const script = fileURLToPath(new URL('./generations-agent.mjs', import.meta.url));
  const directory = join(await mkdtemp(join(tmpdir(), 'agy-generations-')), 'run');
  t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
  const layers = [];
  const start = async (run, mode) => {
    await standIn(script, { args: [mode, String.fromCharCode(65 + layers.length)] })(run);
    const layer = { child: run.child, started: Date.now() };
    run.closed.then(() => { layer.ended = Date.now(); });
    layers.push(layer);
  };
  const stop = new AbortController(), updates = [], stray = [];
  const native = await openRun({ directory, stop, signal: stop.signal, catalog: true, forward: () => ({ status: 403, body: '' }),
    launch: async run => {
      await start(run, 'good');
      run.park = async () => {
        run.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: '_test/exit', params: { lingerMs } }) + '\n');
        return true;
      };
      run.wake = async () => {
        const [mode, restored] = plan.shift();
        await start(run, mode);
        return restored;
      };
    } });
  const asked = new Map();
  const pump = (async () => {
    for await (const message of native.output) {
      if (message.method === 'session/update') updates.push(message.params.update);
      else if (!message.method && asked.has(message.id)) asked.get(message.id).resolve(message);
      else if (!message.method) stray.push(message);
    }
  })();
  let id = 0;
  const ask = (method, params) => {
    const waiting = Promise.withResolvers();
    asked.set(++id, waiting);
    native.send({ jsonrpc: '2.0', id, method, params }).catch(error => waiting.resolve({ error: { message: error.message } }));
    return waiting.promise;
  };
  const close = async () => { stop.abort(); await native.done; await pump; };
  t.after(close);
  assert.ok((await ask('initialize', { protocolVersion: 1, clientCapabilities: {} })).result);
  const { result: { sessionId } } = await ask('session/new', { cwd: '/project', mcpServers: [] });
  return {
    layers, stray, close,
    // The connection at rest, its Layer saved: gone (its process exited), its output maybe still open.
    async rests() { await until(() => layers.at(-1).child.exitCode !== null, 10_000); },
    async prompt(text) {
      const from = updates.length, answer = await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      return { answer, said: updates.slice(from).map(update => update.content.text).join('') };
    },
  };
}

test('generations: the Layer saved ends its output only after the next request woke the connection; the next Layer starts once it has, and its reply comes through',
  { timeout: 20_000 }, async t => {
    const link = await generations(t, [['good', true]], 1500);
    await link.rests();
    const { answer, said } = await link.prompt('hello');
    assert.equal(answer.result?.stopReason, 'end_turn', JSON.stringify(answer));
    assert.equal(said, 'reply from B');
    const [a, b] = link.layers;
    assert.ok(a.ended && b.started >= a.ended, `B started ${b.started - a.ended} ms after A's output ended`);
    await link.close();
  });

for (const [name, mode] of [
  ['the Layer exits before it answers the adapter\'s initialize', 'die'],
  ['the adapter\'s session/resume is refused', 'refuse-resume'],
]) test(`generations: woken cold, ${name}: the request is told, the connection goes on, the next request tries again and the close ends`,
  { timeout: 20_000 }, async t => {
    const link = await generations(t, [[mode, false], ['good', false]], 0);
    await link.rests();
    const failed = await link.prompt('hello');
    assert.match(failed.answer.error?.message ?? '', /Antigravity 未能重新打开会话：/, JSON.stringify(failed.answer));
    const { answer, said } = await link.prompt('again');
    assert.equal(answer.result?.stopReason, 'end_turn', JSON.stringify(answer));
    assert.equal(said, 'reply from C');
    assert.deepEqual(link.stray, [], 'the answers to the adapter\'s own requests go no further');
    await link.close();
    assert.ok(link.layers.every(layer => layer.child.exitCode !== null || layer.child.signalCode !== null));
  });

test('generations: woken cold, the Layer answers nothing and the connection goes meanwhile: the request is told and the close ends',
  { timeout: 20_000 }, async t => {
    const link = await generations(t, [['mute', false]], 0);
    await link.rests();
    const asked = link.prompt('hello');
    await until(() => link.layers.length === 2, 5_000);
    await link.close();
    assert.ok((await asked).answer.error, 'the request is answered with an error');
  });

// Core's session host (CODA_TEST_CODA_BACKEND's adapters/session-host.mjs) in isolated mode, holding the lent adapter as a lent
// connection's: hosted-entry.mjs, agent/isolated-entry.mjs with the test's Layer configuration (`config`), in `directory`.
// `ask` sends an ACP request through the host's socket; `close()` closes it as Core does when it lets the connection go, and
// resolves once the host has finished: how long that took, and the end of the adapter's standard error the host told.
const HOST = BACKEND && join(BACKEND, 'src/adapters/session-host.mjs');
const hostedSkip = skip || (!BACKEND ? 'CODA_TEST_CODA_BACKEND 未设置（coda 仓 9a799ea 起的 backend 目录，已装依赖）' : false);
async function hosted(t, directory, config) {
  const dir = await mkdtemp('/tmp/agyh-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = spawn(process.execPath, [HOST, '--dir', join(dir, 'h'), '--cwd', directory, '--isolated', process.execPath,
    fileURLToPath(new URL('./hosted-entry.mjs', import.meta.url))],
  { env: { ...process.env, CODA_ISOLATED_DIR: directory, CODA_TEST_HOSTED: JSON.stringify(config) }, stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = once(host, 'exit');
  while (!existsSync(join(dir, 'h', 'sock'))) await delay(20);
  // A test that failed before its close leaves neither the host nor the adapter's group (and a Layer in it) running.
  const { agentPid } = JSON.parse(await readFile(join(dir, 'h', 'host.json'), 'utf8'));
  t.after(() => { for (const pid of [host.pid, -agentPid]) try { process.kill(pid, 'SIGKILL'); } catch {} });
  const socket = createConnection(join(dir, 'h', 'sock'));
  await once(socket, 'connect');
  const waiting = new Map(), updates = [], ended = Promise.withResolvers();
  createInterface({ input: socket }).on('line', line => {
    const frame = JSON.parse(line);
    if (frame.type === 'exit') ended.resolve(frame);
    if (frame.type !== 'entry' || frame.dir !== 'in') return;
    const { message } = frame;
    if (message.method === 'session/update') updates.push(message.params.update);
    else if (!message.method) waiting.get(message.id)?.resolve(message);
  });
  socket.write(JSON.stringify({ type: 'attach', protocol: 1 }) + '\n');
  let id = 0;
  const ask = async (method, params) => {
    const answer = Promise.withResolvers();
    waiting.set(++id, answer);
    socket.write(JSON.stringify({ type: 'send', message: { jsonrpc: '2.0', id, method, params } }) + '\n');
    const message = await answer.promise;
    assert.ok(message.result, JSON.stringify(message.error));
    return message.result;
  };
  return {
    ask,
    initialize: () => ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: { friendMcpNames: [] } } }),
    async prompt(sessionId, said) {
      const from = updates.length;
      assert.equal((await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: said }] })).stopReason, 'end_turn');
      return updates.slice(from).filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content.text).join('').trim();
    },
    async close() {
      const sent = Date.now();
      socket.write(JSON.stringify({ type: 'close' }) + '\n');
      const [frame] = await Promise.all([ended.promise, exited]);
      return { ms: Date.now() - sent, stderr: frame.stderr ?? '' };
    },
  };
}

// The processes still running whose command line names `directory` (a Layer's -host-dir and -state are in it), once the host
// has gone: none may be left.
async function leftIn(directory) {
  for (let tries = 0; ; tries++) {
    const { stdout } = await exec('/bin/ps', ['-Ao', 'pid=,args=']);
    const left = stdout.split('\n').filter(line => line.includes(directory));
    if (!left.length || tries === 10) return left;
    await delay(100);
  }
}


test('hosted (Core session host, pure Go Layer): the resting session is saved before Core lets the connection go, the close ends at once with no Layer left, and the next connection restores it',
  { skip: hostedSkip, timeout: 600_000 }, async t => {
    const model = await codeModel(t);
    const profile = await profileFor(t, model, { go: true });
    const directory = join(await mkdtemp(join(tmpdir(), 'agy-snapshot-hosted-')), 'run');
    t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
    await mkdir(directory, { mode: 0o700 });
    const config = { agy: AGY, layer: { path: LAYER, sha256: await fileDigest(LAYER), snapshot: true }, profile };
    const code = `layer-code-${randomBytes(12).toString('hex')}`;

    let link = await hosted(t, directory, config);
    await link.initialize();
    const { sessionId } = await link.ask('session/new', { cwd: '/project', mcpServers: [] });
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    const answered = Date.now();
    await until(() => existsSync(join(directory, 'snapshots', 'saved.json')), 15_000);
    const parked = Date.now() - answered;
    // Saved before Core's 5 s at rest, with room to spare.
    assert.ok(parked < 4500, `${parked} ms`);
    let closed = await link.close();
    t.diagnostic(`第一轮答完 ${parked} ms 存好；close 到托管退出 ${closed.ms} ms`);
    assert.ok(closed.ms < 800 + 500, `${closed.ms} ms`);
    assert.match(closed.stderr, /已空闲存盘（代次 1/);
    assert.deepEqual(await leftIn(directory), []);

    link = await hosted(t, directory, config);
    await link.initialize();
    const asked = model.bodies.length;
    await link.ask('session/load', { sessionId, cwd: '/project', mcpServers: [] });
    assert.equal(await link.prompt(sessionId, ASK), code);
    assert.ok(!JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'no restart notice to the model');
    assert.ok(!(await secondTurn(directory, sessionId, code)).toLowerCase().includes(NOTICE), 'no restart notice in the transcript');
    await savedAt(directory, 2);
    closed = await link.close();
    assert.ok(closed.ms < 800 + 500, `${closed.ms} ms`);
    assert.doesNotMatch(closed.stderr, /快照未能恢复/);
    assert.deepEqual(await leftIn(directory), []);
  });

// A stand-in for the Layer process (fake-layer.mjs), started by startLayer as the Layer that saves: agy's part answered, its
// control socket answering as `answers` says (each op: { ms, answer } after ms, or null: never), ignoring SIGTERM.
async function stalled(t, answers) {
  const directory = join(await mkdtemp(join(tmpdir(), 'agy-snapshot-stalled-')), 'run');
  t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
  await mkdir(directory, { mode: 0o700 });
  const log = join(directory, '..', 'fake-layer.ndjson');
  const config = { agy: AGY, layer: { path: LAYER, sha256: await fileDigest(LAYER), snapshot: true }, profile: { steps: 1 },
    fake: { script: fileURLToPath(new URL('./fake-layer.mjs', import.meta.url)), log, answers } };
  const marks = async () => existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) : [];
  const link = await hosted(t, directory, config);
  await link.initialize();
  await link.ask('session/new', { cwd: '/project', mcpServers: [] });
  return { directory, link, marks };
}

test('hosted: the control socket does not answer the pause and Core lets the connection go meanwhile; the close still ends within the host\'s grace and no Layer is left, though it ignores SIGTERM',
  { skip: hostedSkip, timeout: 60_000 }, async t => {
    const { directory, link, marks } = await stalled(t, { pause: null });
    await until(async () => (await marks()).some(mark => mark.op === 'pause'), 10_000);
    const closed = await link.close();
    t.diagnostic(`close 到托管退出 ${closed.ms} ms`);
    assert.ok(closed.ms < 800 + 500, `${closed.ms} ms`);
    assert.deepEqual(await leftIn(directory), []);
    assert.ok((await marks()).some(mark => mark.signal === 'SIGTERM'), 'the host signalled the Layer with the adapter\'s group');
  });

test('hosted: answers that each come within the control budget but not all of them: the budget is one for all, the Layer is ended at its end, nothing saved, and the close leaves no Layer',
  { skip: hostedSkip, timeout: 60_000 }, async t => {
    const ok = answer => ({ ms: 1200, answer });
    const { directory, link, marks } = await stalled(t, { pause: ok({ ok: true, state: 'paused' }), inventory: ok(saveable),
      dump: ok({ ok: true, state: 'suspended', snapshot: { restorable: true, generation: 1, bytes: 1 } }) });
    await until(async () => (await marks()).some(mark => mark.signal === 'SIGTERM'), 15_000);
    const seen = await marks(), at = op => seen.find(mark => mark.op === op || mark.signal === op).at;
    assert.deepEqual(seen.filter(mark => mark.op).map(mark => mark.op), ['pause', 'inventory', 'dump']);
    // From the pause asked to the Layer ended: the one budget (3 s), short of the dump's answer (3.6 s).
    const spent = at('SIGTERM') - at('pause');
    assert.ok(spent >= 2900 && spent < 3500, `${spent} ms`);
    assert.ok(!existsSync(join(directory, 'snapshots', 'saved.json')));
    const closed = await link.close();
    assert.ok(closed.ms < 800 + 500, `${closed.ms} ms`);
    assert.match(closed.stderr, /空闲存盘未成，结束 Layer，下一请求冷启动：控制通道 3000 毫秒内没有应答完/);
    assert.deepEqual(await leftIn(directory), []);
  });

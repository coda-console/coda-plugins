// An idle lent session saved to disk and restored by the next connection (agent/snapshot.mjs), for real: the original agy in a
// real Layer (layer-fixture.mjs's CODA_TEST_AGY_LAYER, whose build also has the pure Go engine), its model a local fake that
// answers from the history it is sent; no model request leaves the machine, no keychain is read (the launcher key is the one
// the adapter makes in the session's directory). Saving runs on the pure Go engine with no workspace mount, and in the lending
// configuration (HVF, the project machine's workspace mounted, its commands) at the production entry under Core's session host.
// The control protocol steps that fail are driven against a fake control socket.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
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
import { CONTROL_MS, suspend } from '../../../plugins/antigravity/agent/snapshot.mjs';
import { openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { registerRuntime } from '../../../plugins/antigravity/isolated-runtime.mjs';
import { FILES_SERVER, fakeProject, forwardTo } from './fake-project-files.mjs';
import { standIn } from './stand-in-launch.mjs';
import { AGY, BACKEND, LAYER, command, exec, skip } from './layer-fixture.mjs';

const MODEL = 'model.layer.test:8080';
const ASK = 'What was the code word I asked you to remember? Reply with the code word only.';
const CODE = /layer-code-[0-9a-f]{24}/g;
const NOTICE = 'server restart';
const remember = code => `Remember the code word ${code}. Reply with exactly OK and nothing else.`;
// A turn whose command goes on at the project machine (agy moves it to the background after 2 s and waits for it).
const LONG = 'coda-step:LONG';

// Gemini API key mode answered here, from the history each request carries (never from memory): the question for the code
// word, in what the user said since the model last spoke (a cold resume adds its notice after the question), gets the one
// code word earlier in the conversation; LONG (with agy's tools offered), a command that goes on running; anything else, OK.
// Every request body is kept.
async function codeModel(t) {
  const bodies = [], sockets = new Set();
  const server = createHttp(async (request, response) => {
    const body = JSON.parse(await text(request));
    bodies.push(body);
    sockets.add(request.socket);
    const contents = body.contents ?? [];
    const turn = contents.findLastIndex(content => content.role === 'model') + 1;
    const codes = [...new Set(JSON.stringify(contents.slice(0, turn)).match(CODE) ?? [])];
    const recent = JSON.stringify(contents.slice(turn)), tools = (body.tools ?? []).some(tool => tool.functionDeclarations?.length);
    const said = recent.includes(ASK) ? { text: codes.length === 1 ? codes[0] : 'NO-SINGLE-CODE' }
      : recent.includes(LONG) && tools ? { functionCall: command('echo started; sleep 300; echo late', 2000) } : { text: 'OK' };
    const answer = { candidates: [{ content: { role: 'model', parts: [said] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'fake' };
    const url = new URL(request.url, 'http://fake');
    if (url.searchParams.get('alt') === 'sse') return response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(url.pathname.endsWith('streamGenerateContent') ? [answer] : answer));
  });
  // End the HTTP response but leave the TCP connection open past Layer's 10 s tcp-recent window.
  server.keepAliveTimeout = 30_000;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: server.address().port, bodies, sockets };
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
// skips the provider check, as a catalog run does). `start` starts each Layer process in place of spawn; `agy` is the agy it is
// given.
async function connect(t, { directory, layer, profile, project, start = spawn, agy = AGY }) {
  const stop = new AbortController(), writes = [], launches = [], updates = [], stray = [];
  const spawnLayer = (path, args, options) => {
    const child = start(path, args, options);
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
    forward: project ? forwardTo(project.url) : () => ({ status: 403, body: '' }), executable: async () => agy,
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
        const { op, waive } = JSON.parse(buffered.slice(0, end));
        buffered = buffered.slice(end + 1);
        ops.push([op, waive]);
        const reply = Object.hasOwn(answers, op) ? answers[op] : { ok: true };
        const answer = typeof reply === 'function' ? reply(waive) : reply;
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

const recent = ['tcp-recent'];
const rejectWaive = waive => waive ? { ok: false, reason: 'unknown field "waive"' } : blocked;
const committed = { ok: true, snapshot: { restorable: true, generation: 1, bytes: 1 } };
for (const [name, answers, ops, saved, message] of [
  ['ignored by an older Layer', { inventory: saveable, dump: committed },
    [['inventory', recent], ['dump', undefined]], true, /不支持 tcp-recent 豁免（inventory 应答没有 waived/],
  ['rejected by an older Layer', { inventory: rejectWaive },
    [['inventory', recent], ['inventory', undefined], ['resume', undefined]], false, /不支持 tcp-recent 豁免（inventory unknown field "waive"/],
  ['checked again at dump', { inventory: { ...saveable, waived: [] }, dump: { ...committed, waived: [{ conn: 1, code: 'tcp-recent' }] } },
    [['inventory', recent], ['dump', recent]], true, /已空闲存盘.*tcp-recent waived 1 条连接/],
]) test(`suspend: tcp-recent waiver ${name}`, async t => {
  const logged = logs(t);
  const layer = await fakeControl(t, answers);
  assert.equal(await suspend({ control: layer.path, initialized: {}, session: 's' }, layer.dir), saved);
  assert.deepEqual(layer.ops, [['pause', undefined], ...ops]);
  assert.match(logged.join('\n'), message);
  assert.ok(logged.some(line => line.includes(saved ? '已空闲存盘' : 'Layer 照常运行')));
});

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
  assert.deepEqual(layer.ops.map(([op]) => op), asked);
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

// Woken cold on the same connection (the snapshot refused), agy is opened as the connection had it, its configuration included:
// each Layer a stand-in for agy (fixture.mjs, a cold start on its defaults, model `m` at `medium`; a prompt's answer says the model
// and thinking level it ran under), saved by exiting, woken cold (`wake` false) with the environment `woken` gives next. `writes`:
// what the adapter wrote each Layer, in order.
test('woken cold on the same connection, agy is given again the model and thinking level the client chose before the prompt goes on; one it refuses fails the prompt, and the next request tries again',
  { timeout: 30_000 }, async t => {
    const fixture = fileURLToPath(new URL('./fixture.mjs', import.meta.url));
    const directory = join(await mkdtemp(join(tmpdir(), 'agy-generations-config-')), 'run');
    t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
    const writes = [], layers = [], woken = [];
    const start = async (run, env) => {
      await standIn(fixture, { args: ['acp'], env })(run);
      const sent = [], write = run.child.stdin.write.bind(run.child.stdin);
      run.child.stdin.write = (chunk, ...rest) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const { method, params } = JSON.parse(line);
          sent.push(method === 'session/set_config_option' ? [method, params.configId, params.value] : [method]);
        }
        return write(chunk, ...rest);
      };
      writes.push(sent);
      layers.push(run.child);
    };
    const stop = new AbortController(), updates = [], stray = [];
    const native = await openRun({ directory, stop, signal: stop.signal, catalog: true, forward: () => ({ status: 403, body: '' }),
      launch: async run => {
        await start(run);
        run.park = async () => {
          run.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'exit', method: 'fake/exit', params: {} }) + '\n');
          return true;
        };
        run.wake = async () => {
          await start(run, woken.shift());
          return false;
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
    t.after(async () => { stop.abort(); await native.done; await pump; });
    const rests = () => until(() => layers.at(-1).exitCode !== null, 10_000);
    const prompt = text => ask('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    // A prompt answered, under the model and thinking level chosen.
    const chosen = answer => assert.deepEqual([answer.result?.stopReason, answer.result?.config], ['end_turn', { model: 'xh', thought_level: 'high' }],
      JSON.stringify(answer));
    assert.ok((await ask('initialize', { protocolVersion: 1, clientCapabilities: {} })).result);
    const { result: { sessionId } } = await ask('session/new', { cwd: '/project', mcpServers: [] });
    for (const [configId, value] of [['model', 'xh'], ['thought_level', 'high']])
      assert.ok((await ask('session/set_config_option', { sessionId, configId, value })).result);
    // A choice agy refuses is not the connection's: it is not set again.
    assert.ok((await ask('session/set_config_option', { sessionId, configId: 'model', value: 'nonesuch' })).error);
    chosen(await prompt('one'));

    await rests();
    woken.push(undefined);
    chosen(await prompt('two'));
    assert.deepEqual(writes[1], [['initialize'], ['session/resume'], ['session/set_config_option', 'model', 'xh'],
      ['session/set_config_option', 'thought_level', 'high'], ['session/prompt']]);

    // agy refuses the model as it is set again: the prompt is told and not sent; the next request wakes it again.
    await rests();
    woken.push({ FAKE_AGY_FAIL_MODEL: 'xh' }, undefined);
    assert.match((await prompt('three')).error?.message ?? '', /Antigravity 未能重新打开会话：invalid model xh/);
    assert.deepEqual(writes[2], [['initialize'], ['session/resume'], ['session/set_config_option', 'model', 'xh']]);
    chosen(await prompt('four'));
    assert.deepEqual(writes[3].at(-1), ['session/prompt']);
    assert.deepEqual(stray, [], 'the answers to the adapter\'s own requests go no further');
  });

// startLayer around a Layer stood in by generations-agent.mjs (agy's part, each request answered), which begins its session as
// the Layer does (its -state directory made): what the adapter decides of saving before and around a Layer, with no Layer and no
// agy. The stand-in is the artifact (not executable: the audit's verification fails, logged only); agy is this node.
const STAND_IN = fileURLToPath(new URL('./generations-agent.mjs', import.meta.url));
const standInLayer = (_path, args, options) => {
  mkdirSync(args[args.indexOf('-state') + 1], { recursive: true });
  return spawn(process.execPath, [STAND_IN, 'good', 'L'], options);
};
const standInConfig = async () => ({ path: STAND_IN, sha256: await fileDigest(STAND_IN), snapshot: true });
const standInRound = async (t, directory) => {
  const link = await connect(t, { directory, layer: await standInConfig(), start: standInLayer, agy: process.execPath });
  await link.initialize();
  assert.equal(await link.prompt(await link.open(), 'hello'), 'reply from L');
  await link.close();
  return link;
};

test('a snapshot store that cannot be made anew (its directory not writable) turns saving off for the connection: agy starts cold without the saving flags, and the snapshot it held is never restored',
  { timeout: 30_000 }, async t => {
    const logged = logs(t);
    const root = await mkdtemp(join(tmpdir(), 'agy-snapshot-store-')), directory = join(root, 'run'), store = join(directory, 'snapshots');
    const { sha256 } = await standInConfig();
    await mkdir(store, { recursive: true, mode: 0o700 });
    await writeFile(join(store, 'key'), randomBytes(32), { mode: 0o600 });
    await writeFile(join(store, 'saved.json'), JSON.stringify({ session: 'gone', snapshot: 'one.snap', generation: 1, initialize: {}, layerSha256: sha256 }));
    await writeFile(join(store, 'one.snap'), randomBytes(64));
    await chmod(store, 0o500);
    t.after(async () => {
      for (const name of await readdir(directory)) if (name.startsWith('snapshots')) await chmod(join(directory, name), 0o700);
      await rm(root, { recursive: true, force: true });
    });

    let link = await standInRound(t, directory);
    assert.deepEqual(link.launches.map(launch => [control(launch), launch.args.includes('-restore'), launch.detached, launch.descriptors]), [[false, false, true, 3]]);
    assert.match(logged.join('\n'), /空闲存盘不可用，本次冷启动不带存盘参数：快照存储出错：/);
    assert.ok(!existsSync(join(store, 'saved.json')), 'the snapshot is no longer where a restore finds it');

    // The next connection makes a store anew and saves as before; nothing is restored.
    link = await standInRound(t, directory);
    assert.deepEqual(link.launches.map(launch => [control(launch), launch.args.includes('-restore')]), [[true, false]]);
    assert.ok(existsSync(join(store, 'key')) && !existsSync(join(store, 'saved.json')));
  });

test('a friend\'s session opened through the direct route of older versions (no participant binding, so revoking the grant cannot find it) is marked as its grant is admitted and never saved: agy starts cold without the saving flags, the reason logged, a store left there goes; a delegated session saves',
  { timeout: 30_000 }, async t => {
    const logged = logs(t);
    const state = await mkdtemp(join(tmpdir(), 'agy-snapshot-unbound-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const kind = 'coda/agent-runtime@1', machine = 'ed25519:' + randomBytes(32).toString('hex');
    const host = createMockCoda({ plugin: { id: 'antigravity', state }, records: [
      { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'antigravity', agent: 'antigravity' } },
      { kind: 'friends/agent-bridge@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'friends', spec: {} }] });
    const coda = { ...host.coda, query: async () => ({ subject: { kind: 'machine', key: machine }, id: randomUUID(), from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER }) };
    const dispose = await registerRuntime(coda, { agent: 'antigravity', title: 'Antigravity' });
    t.after(async () => { dispose(); await host.close(); });
    const [{ id }] = await host.coda.list(kind, { scope: 'local' });
    const opened = async caller => {
      const participant = randomUUID();
      const { scope } = await host.contribute(kind, 'execution-grant', { record: { kind, id }, caller, principal: ['friend', null, machine], participant, authorizationId: null });
      return join(state, 'isolated-sessions', createHash('sha256').update(scope).digest('hex'), participant);
    };
    const direct = await opened({ friend: { machine } }), delegated = await opened({ delegatedFriend: { machine } });
    assert.ok(existsSync(join(direct, 'unbound-grant')) && !existsSync(join(delegated, 'unbound-grant')));
    // What an earlier session there saved goes, unrestored.
    await mkdir(join(direct, 'snapshots'), { mode: 0o700 });
    await writeFile(join(direct, 'snapshots', 'saved.json'), '{}');

    let link = await standInRound(t, direct);
    assert.deepEqual(link.launches.map(launch => [control(launch), launch.args.includes('-restore'), launch.detached, launch.descriptors]), [[false, false, true, 3]]);
    assert.match(logged.join('\n'), /空闲存盘不可用，本次冷启动不带存盘参数：会话经旧版直连入口打开/);
    assert.match(logged.join('\n'), /空闲存盘未进行，按冷恢复结束 Layer：会话经旧版直连入口打开/);
    assert.ok(!existsSync(join(direct, 'snapshots')));

    await mkdir(delegated, { recursive: true, mode: 0o700 });
    link = await standInRound(t, delegated);
    assert.deepEqual(link.launches.map(control), [true]);
  });

// Lending as Core runs it: its session host (CODA_TEST_CODA_BACKEND's adapters/session-host.mjs) in isolated mode holding the
// manifest's `isolated.command` (agent/isolated-entry.mjs, as it is), given what Core and the lender machine give it: the plugin
// settings (CODA_PLUGIN_SETTINGS: the Layer artifact, its digest, idle saving), the agy Coda found (CODA_TOOLS), the session's
// directory (CODA_ISOLATED_DIR), a HOME of its own, and the project machine through the host's MCP entrance
// (CODA_ISOLATED_MCP), each callback answered here by a fake project machine. What a test gives the entry from outside: the fake
// model, the Layer profile it reads from CODA_ANTIGRAVITY_TEST_PROFILE (agy's own calls to Google go to a local sink that closes
// them), and the lender's login, a temporary token file it reads from CODA_ANTIGRAVITY_TEST_LOGIN in place of the keychain: no
// keychain is asked, which the session checks as it ends (no `security` started). observe-entry.mjs watches the adapter (marks:
// its SIGTERM and exit, its log lines, each program it starts, the Layers and what it writes them, how a prompt's send and the
// run's done settle). These tests judge times (a save before Core's 5 s at rest, an exit within the host's grace), which a busy
// disk lengthens (a dump writes the whole guest): run this file alone, not alongside other Layer tests (--test-concurrency=1).
const HOST = BACKEND && join(BACKEND, 'src/adapters/session-host.mjs');
const hostedSkip = skip || (!BACKEND ? 'CODA_TEST_CODA_BACKEND 未设置（coda 仓 9a799ea 起的 backend 目录，已装依赖）' : false);
const PLUGIN = fileURLToPath(new URL('../../../plugins/antigravity', import.meta.url));
const ISOLATED = JSON.parse(await readFile(join(PLUGIN, 'package.json'), 'utf8')).contributes.agents.find(agent => agent.id === 'antigravity').isolated.command;
const OBSERVE = fileURLToPath(new URL('./observe-entry.mjs', import.meta.url));
// Core's session host: SIGTERM to the adapter's group, SIGKILL this long after (domain/agent-protocol.mjs TERM_GRACE). Core lets a
// lent connection go once the session has rested this long (service.mjs restDeadline).
const TERM_GRACE = 800, REST = 5000;
const GOOGLE = ['www.googleapis.com:443', 'oauth2.googleapis.com:443', 'daily-cloudcode-pa.googleapis.com:443', 'cloudcode-pa.googleapis.com:443'];

// One lending session (its directory, home, project machine, model) and its connections. `model`: a fake model (the code word one)
// and the profile naming it; none for a stand-in Layer. `connect(layer, snapshot)`: a connection, its Layer the artifact at `layer`
// with that digest in the settings. `marks()`: observe-entry.mjs's marks so far; `logged(from)`: the adapter's log lines from mark
// `from`; `saved(link, generation)`: `saved.json` once the adapter logged that generation saved (and the mark's time) after the
// save the last call found, or the connection closed and the failure told with what it logged; `trace(from)`: the Layers started from mark `from` on (`launches`), the ACP
// methods written to them (`writes`), their ends.
async function lending(t, { model = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agy-lending-'));
  const directory = join(root, 'run'), home = join(root, 'home'), file = join(root, 'observe.ndjson'), login = join(root, 'login');
  await mkdir(directory, { mode: 0o700 });
  await mkdir(home, { mode: 0o700 });
  await writeFile(login, JSON.stringify({ auth_method: 'oauth', token: { access_token: `fake-${randomBytes(8).toString('hex')}` } }), { mode: 0o600 });
  const project = await fakeProject(t, { 'notes.txt': 'notes\n' });
  const forward = forwardTo(project.url), garbled = [];
  let fake, profile, sunk = 0;
  if (model) {
    fake = await codeModel(t);
    const sink = createServer(socket => { sunk++; socket.destroy(); });
    await new Promise(resolve => sink.listen(0, '127.0.0.1', resolve));
    t.after(() => sink.close());
    const given = await profileFor(t, fake, { go: false });
    given.tcp = { ...given.tcp, ...Object.fromEntries(GOOGLE.map(target => [target, `127.0.0.1:${sink.address().port}`])) };
    profile = join(root, 'profile.json');
    await writeFile(profile, JSON.stringify(given));
  }
  const marks = async () => existsSync(file) ? (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) : [];
  const logged = async (from = 0) => (await marks()).slice(from).filter(mark => mark.log).map(mark => mark.log);
  // No keychain was asked: of the programs the adapters started (the Layers among them, so the watch saw them), none is `security`.
  t.after(async () => {
    try {
      const started = (await marks()).filter(mark => mark.started).map(mark => mark.started);
      assert.ok(started.length, 'the adapter was watched');
      assert.deepEqual(started.filter(program => program.endsWith('/security') || program === 'security'), []);
      // Each MCP callback came through the host whole, and reached the project machine whole.
      assert.deepEqual([garbled, project.garbled], [[], []]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  t.after(async () => { if (sunk) t.diagnostic(`agy 对 Google 的连接被本机 sink 关掉 ${sunk} 次`); });
  let found = 0;
  return {
    directory, project, model: fake, marks, logged,
    connect: async (layer = LAYER, snapshot = true) => host(t, directory, {
      CODA_PLUGIN_SETTINGS: JSON.stringify({ 'antigravity.layerPath': layer, 'antigravity.layerSha256': await fileDigest(layer), 'antigravity.idleSnapshot': snapshot }),
      CODA_TOOLS: JSON.stringify({ agy: AGY }), HOME: home, CODA_ANTIGRAVITY_TEST_LOGIN: login, CODA_TEST_OBSERVE: file,
      ...profile ? { CODA_ANTIGRAVITY_TEST_PROFILE: profile } : {},
    }, forward, garbled),
    async saved(link, generation) {
      const said = new RegExp(`已空闲存盘（代次 ${generation}，`), next = async () => (await marks()).findIndex((mark, index) => index >= found && said.test(mark.log ?? ''));
      try {
        await until(async () => await next() >= 0, 15_000);
      } catch (error) {
        assert.fail(`${error.message}\n${(await link.close()).stderr}`);
      }
      found = await next();
      return { ...await saved(directory), at: (await marks())[found++].at };
    },
    async trace(from) {
      const seen = (await marks()).slice(from);
      return { launches: seen.filter(mark => mark.launch), writes: seen.filter(mark => 'write' in mark).map(mark => mark.write),
        ended: seen.filter(mark => mark.ended).map(mark => mark.ended) };
    },
  };
}

// The session host holding the entry in `directory` with `env`, a connection of it as the backend attaches: `ask` sends an ACP
// request and waits for its answer, `post` only sends it, `notify` sends a notification; each MCP callback of the adapter is
// answered by `forward` (the project machine); one whose request body is no JSON is kept in `garbled` (the host's frame as it
// came), and forwarded all the same. `before(at)`: the time of the last message on the connection (either way, callbacks
// included) before `at`, where Core's rest begins; `since(at)`: how long after `at` each message since came. `close()` closes it as Core does when it lets the connection go, and resolves
// once the host has finished: how long that took (for the log only), how the adapter exited, the end of its standard error.
async function host(t, directory, env, forward, garbled) {
  const dir = await mkdtemp('/tmp/agyh-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [HOST, '--dir', join(dir, 'h'), '--cwd', directory, '--isolated', '--', '/bin/sh', '-c', ISOLATED],
    { env: { ...process.env, ...env, CODA_ISOLATED_DIR: directory, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: PLUGIN,
      NODE_OPTIONS: `--import ${OBSERVE}` }, stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = once(child, 'exit');
  while (!existsSync(join(dir, 'h', 'sock'))) await delay(20);
  // A test that failed before its close leaves neither the host nor the adapter's group (and a Layer in it) running.
  const { agentPid } = JSON.parse(await readFile(join(dir, 'h', 'host.json'), 'utf8'));
  t.after(() => { for (const pid of [child.pid, -agentPid]) try { process.kill(pid, 'SIGKILL'); } catch {} });
  const socket = createConnection(join(dir, 'h', 'sock'));
  await once(socket, 'connect');
  const waiting = new Map(), updates = [], messages = [], ended = Promise.withResolvers();
  const send = message => {
    messages.push(Date.now());
    socket.write(JSON.stringify({ type: 'send', message }) + '\n');
  };
  createInterface({ input: socket }).on('line', async line => {
    const frame = JSON.parse(line);
    if (frame.type === 'exit') ended.resolve(frame);
    if (frame.type !== 'entry' || frame.dir !== 'in') return;
    messages.push(Date.now());
    const { message } = frame;
    if (message.method === '_coda/isolated/mcp') {
      const { server, method, headers, body } = message.params.request;
      try { JSON.parse(body); } catch { garbled.push(line); }
      const { status, headers: answered, body: text } = await forward(JSON.stringify({ server, method, headers, body }), new AbortController().signal);
      return send({ jsonrpc: '2.0', id: message.id, result: { status, headers: answered, body: text } });
    }
    if (message.method === 'session/update') updates.push(message.params.update);
    else if (!message.method) waiting.get(message.id)?.resolve(message);
  });
  socket.write(JSON.stringify({ type: 'attach', protocol: 1 }) + '\n');
  let id = 0;
  const post = (method, params) => {
    const answer = Promise.withResolvers();
    waiting.set(++id, answer);
    send({ jsonrpc: '2.0', id, method, params });
    return answer.promise;
  };
  const ask = async (method, params) => {
    const message = await post(method, params);
    assert.ok(message.result, JSON.stringify(message.error));
    return message.result;
  };
  return {
    ask, post,
    notify: (method, params) => send({ jsonrpc: '2.0', method, params }),
    before: at => messages.findLast(time => time <= at),
    since: at => messages.filter(time => time > at).map(time => time - at),
    initialize: () => ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: { friendMcpNames: [], providerMcpNames: [FILES_SERVER] } } }),
    open: () => ask('session/new', { cwd: '/project', mcpServers: [] }).then(opened => opened.sessionId),
    load: sessionId => ask('session/load', { sessionId, cwd: '/project', mcpServers: [] }),
    async prompt(sessionId, said) {
      const from = updates.length;
      assert.equal((await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: said }] })).stopReason, 'end_turn');
      return updates.slice(from).filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content.text).join('').trim();
    },
    async close() {
      const sent = Date.now();
      socket.write(JSON.stringify({ type: 'close' }) + '\n');
      const [frame] = await Promise.all([ended.promise, exited]);
      return { ms: Date.now() - sent, code: frame.code, signal: frame.signal, stderr: frame.stderr ?? '' };
    },
  };
}

// A cold resume's turn may say something of the restart before it answers: the answer is its last line.
const answered = said => said.split('\n').filter(Boolean).at(-1);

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
// The Layer processes still running for the session in `directory` (the host names it too).
const layersIn = async directory => (await exec('/bin/ps', ['-Ao', 'pid=,args='])).stdout.split('\n')
  .filter(line => line.includes(directory) && line.includes(' guest '));
const flags = launch => ['-hardware', '-provider', '-control', '-snapshot-key', '-generation', '-restore'].filter(flag => launch.launch.includes(flag));

// The connection closed as Core lets it go: the adapter, sent SIGTERM with its group, exits of itself (0) within the host's grace,
// from the SIGTERM it was sent (observe-entry.mjs); nothing of the session is left running. How long the close took end to end is
// told, not judged.
async function closes(t, lent, link) {
  const from = (await lent.marks()).length;
  const closed = await link.close();
  const seen = (await lent.marks()).slice(from);
  const term = seen.find(mark => mark.signal === 'SIGTERM'), exit = seen.find(mark => 'exit' in mark);
  assert.ok(term && exit, JSON.stringify(seen.filter(mark => !mark.log)));
  t.diagnostic(`SIGTERM 到适配器退出 ${exit.at - term.at} ms（close 到托管退出 ${closed.ms} ms）`);
  assert.ok(exit.at - term.at < TERM_GRACE, `${exit.at - term.at} ms`);
  assert.deepEqual([exit.exit, closed.code, closed.signal], [0, 0, null], closed.stderr);
  assert.deepEqual(await leftIn(lent.directory), []);
  return closed;
}
// Saved before Core lets the connection go: from the last message on the connection (where Core's rest begins) to the save.
function savedInTime(t, link, saved) {
  const rested = saved.at - link.before(saved.at);
  t.diagnostic(`最后一条消息到存好 ${rested} ms`);
  assert.ok(rested < REST, `${rested} ms`);
  return rested;
}

test('lending (production entry, HVF with the workspace mount): each round at rest is saved and its Layer ends; the next connection restores it, with no restart notice and no initialize to agy, round after round',
  { skip: hostedSkip, timeout: 1_800_000 }, async t => {
    const lent = await lending(t);
    const { directory, model } = lent, store = join(directory, 'snapshots');
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    let link = await lent.connect();
    const first = await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    let answered = Date.now();
    const rounds = [];
    for (let generation = 1; generation <= 4; generation++) {
      const saved = await lent.saved(link, generation);
      const rested = savedInTime(t, link, saved);
      const log = (await lent.logged()).findLast(line => line.includes(`已空闲存盘（代次 ${generation}，`));
      assert.match(log, /tcp-recent waived [1-9]\d* 条连接/);
      // What came on the connection after the turn's answer, and the adapter's account of the save (each step's time).
      t.diagnostic(`代次 ${generation}：答完后的消息 ${link.since(answered).filter(after => after < saved.at - answered).map(after => `+${after}`).join(' ')} ms；${log}`);
      // Its Layer is gone (its memory with it) while the connection is still there.
      await until(async () => !(await layersIn(directory)).length, 5_000);
      assert.equal(saved.layerSha256, await fileDigest(LAYER));
      const bytes = (await stat(join(store, saved.snapshot))).size;
      const dumped = Number(log.match(/暂停到存好 (\d+) 毫秒/)[1]);
      await closes(t, lent, link);
      if (generation === 4) {
        rounds.push({ generation, rested, dumped, bytes });
        break;
      }

      const from = (await lent.marks()).length, asked = model.bodies.length;
      const connections = model.sockets.size;
      link = await lent.connect();
      const began = Date.now();
      assert.deepEqual(await link.initialize(), first);
      const restored = Date.now() - began;
      await link.load(sessionId);
      const ready = Date.now() - began;
      assert.equal(await link.prompt(sessionId, ASK), code, `round ${generation + 1} has the first round in its context`);
      answered = Date.now();
      assert.ok(model.sockets.size > connections, 'restored agy reconnected to the model');
      const { launches, writes } = await lent.trace(from);
      assert.deepEqual(launches.map(flags), [['-hardware', '-provider', '-control', '-snapshot-key', '-generation', '-restore']]);
      assert.ok(launches.every(launch => launch.detached === false));
      assert.deepEqual(writes, ['session/resume', 'session/prompt'], 'agy is not given initialize');
      assert.ok(!JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'no restart notice to the model');
      assert.ok(!(await secondTurn(directory, sessionId, code)).toLowerCase().includes(NOTICE), 'no restart notice in the transcript');
      assert.ok(!existsSync(join(store, saved.snapshot)), 'the snapshot taken by the restore is gone');
      rounds.push({ generation, rested, dumped, bytes, restored, ready });
    }
    for (const round of rounds) t.diagnostic(`代次 ${round.generation}：最后一条消息到存好 ${round.rested} ms，暂停到存好 ${round.dumped} ms，快照 ${round.bytes} 字节` +
      (round.restored ? `；下一连接 initialize 恢复 ${round.restored} ms，到 session/load 应答（可接收下一轮）${round.ready} ms` : ''));
  });

test('lending (production entry): a round that ends with its command still running at the project machine is not saved (the Layer\'s inventory finds the process at the provider), the Layer ends as before, and the next connection starts cold and goes on',
  { skip: hostedSkip, timeout: 900_000 }, async t => {
    const lent = await lending(t);
    const { directory, model, project } = lent;
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    let link = await lent.connect();
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    // agy waits for a command it moved to the background before it ends the turn; the turn is cancelled as the command runs,
    // and the project machine, busy, does not take agy's stop of it (EAGAIN): the round ends with the command running there.
    const { busy } = project;
    project.busy = op => op === 'signal';
    const from = (await lent.marks()).length;
    const turn = link.post('session/prompt', { sessionId, prompt: [{ type: 'text', text: LONG }] });
    await until(() => project.spawned.length, 60_000);
    await delay(4000);
    link.notify('session/cancel', { sessionId });
    assert.equal((await turn).result?.stopReason, 'cancelled', JSON.stringify(await turn));
    // At rest, the Layer's inventory names the process at the provider (its remote-process blocker), and the Layer runs on.
    const refused = /空闲存盘未成，Layer 照常运行：盘点有阻挡项：(.*；)?child pid \d+ runs at the provider, which a save does not hold/;
    await until(async () => (await lent.logged(from)).some(line => refused.test(line)), 15_000);
    t.diagnostic((await lent.logged(from)).filter(line => line.includes('空闲存盘')).join('\n'));
    assert.deepEqual(project.running().length, 1);
    assert.equal((await layersIn(directory)).length, 1);
    assert.ok(!existsSync(join(directory, 'snapshots', 'saved.json')));
    assert.ok(!(await lent.logged(from)).some(line => line.includes('已空闲存盘')));
    await closes(t, lent, link);
    project.busy = busy;

    const cold = (await lent.marks()).length, asked = model.bodies.length;
    link = await lent.connect();
    await link.initialize();
    await link.load(sessionId);
    assert.equal(answered(await link.prompt(sessionId, ASK)), code);
    const { launches, writes } = await lent.trace(cold);
    assert.ok(launches.length === 1 && !flags(launches[0]).includes('-restore'), JSON.stringify(launches.map(flags)));
    assert.deepEqual(writes.slice(0, 2), ['initialize', 'session/resume']);
    assert.ok(JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'a cold resume tells the model of a restart');
    // With nothing running, the cold session is saved again.
    savedInTime(t, link, await lent.saved(link, 1));
    await closes(t, lent, link);
  });

// The same build signed again under another identifier, with the same entitlements, at `path`: another artifact, of another digest.
async function resigned(path) {
  const entitlements = `${path}.plist`;
  await copyFile(LAYER, path);
  await writeFile(entitlements, (await exec('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', LAYER])).stdout);
  await exec('/usr/bin/codesign', ['-f', '-s', '-', '-i', 'agy-test-other-layer', '--entitlements', entitlements, path]);
  assert.notEqual(await fileDigest(path), await fileDigest(LAYER));
  return path;
}

test('lending (production entry): a restore refused, of a damaged snapshot or of one another Layer artifact dumped, starts agy cold and the snapshot goes',
  { skip: hostedSkip, timeout: 1_200_000 }, async t => {
    const lent = await lending(t);
    const { directory } = lent, store = join(directory, 'snapshots');
    const other = await resigned(join(directory, '..', 'other-layer'));
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    let link = await lent.connect();
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');

    // The chain's newest generation: the first connection's, then that of the chain each refused restore starts, restored once.
    let generation = 1;
    for (const [name, artifact, reason, refused] of [
      ['a damaged snapshot', LAYER, /快照未能恢复，改为冷恢复：Layer 以 \d+ 退出：.+/, async ({ snapshot }) => {
        const file = join(store, snapshot), bytes = await readFile(file);
        bytes[bytes.length >> 1] ^= 0xff;
        await writeFile(file, bytes);
      }],
      ['another Layer artifact', other, /快照未能恢复，改为冷恢复：快照由另一份 Layer 制品存下，制品摘要不符/, async () => {}],
    ]) {
      const saved = await lent.saved(link, generation);
      await closes(t, lent, link);
      await refused(saved);
      const from = (await lent.marks()).length;
      link = await lent.connect(artifact);
      await link.initialize();
      const { launches, writes } = await lent.trace(from);
      // The damaged one is refused by the Layer, which started restoring it; the other artifact never restores it.
      assert.deepEqual(launches.map(launch => flags(launch).includes('-restore')), artifact === LAYER ? [true, false] : [false], name);
      assert.equal(writes[0], 'initialize', `${name}: agy started cold`);
      assert.ok((await lent.logged(from)).some(line => reason.test(line)), name);
      assert.ok(!existsSync(join(store, saved.snapshot)) && !existsSync(join(store, 'saved.json')), `${name}: the snapshot is gone`);
      await link.load(sessionId);
      assert.equal(answered(await link.prompt(sessionId, ASK)), code, name);
      const again = await lent.saved(link, 1);
      assert.equal(again.layerSha256, await fileDigest(artifact), name);
      await closes(t, lent, link);
      link = await lent.connect(artifact);
      await link.initialize();
      await link.load(sessionId);
      assert.equal(await link.prompt(sessionId, ASK), code, `${name}: the new chain restores`);
      generation = 2;
    }
    await lent.saved(link, 2);
    await closes(t, lent, link);
  });

test('lending (production entry): the artifact at the Layer path replaced while the connection rests saved: the next round starts cold from the file there, and the next save records it',
  { skip: hostedSkip, timeout: 900_000 }, async t => {
    const lent = await lending(t);
    const { directory, model } = lent, store = join(directory, 'snapshots');
    const path = join(directory, '..', 'layer');
    await copyFile(LAYER, path);
    const other = await resigned(join(directory, '..', 'other-layer'));
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    const link = await lent.connect(path);
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    const saved = await lent.saved(link, 1);
    assert.equal(saved.layerSha256, await fileDigest(LAYER));
    // Replaced as an update would replace it: another file renamed over the path.
    await rename(other, path);
    const from = (await lent.marks()).length, asked = model.bodies.length;
    assert.equal(answered(await link.prompt(sessionId, ASK)), code);
    const { launches, writes } = await lent.trace(from);
    assert.deepEqual(launches.map(launch => flags(launch).includes('-restore')), [false], 'the snapshot is not restored by the other artifact');
    assert.deepEqual(writes, ['initialize', 'session/resume', 'session/prompt']);
    assert.ok((await lent.logged(from)).some(line => /快照未能恢复，改为冷恢复：快照由另一份 Layer 制品存下，制品摘要不符/.test(line)));
    assert.ok(!existsSync(join(store, saved.snapshot)));
    assert.ok(JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'cold: agy tells the model of a restart');
    const again = await lent.saved(link, 1);
    assert.equal(again.layerSha256, await fileDigest(path), 'the save records the artifact it ran on');
    await closes(t, lent, link);
  });

test('lending (production entry) with idle saving off: no control socket, key or snapshot; the Layer ends as before and the next connection starts agy cold',
  { skip: hostedSkip, timeout: 900_000 }, async t => {
    const lent = await lending(t);
    const { directory, model } = lent;
    const code = `layer-code-${randomBytes(12).toString('hex')}`;
    let link = await lent.connect(LAYER, false);
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, remember(code)), 'OK');
    await closes(t, lent, link);
    const from = (await lent.marks()).length, asked = model.bodies.length;
    link = await lent.connect(LAYER, false);
    await link.initialize();
    await link.load(sessionId);
    assert.equal(answered(await link.prompt(sessionId, ASK)), code);
    await closes(t, lent, link);
    const { launches } = await lent.trace(0);
    assert.ok(launches.length === 2 && launches.every(launch => flags(launch).join() === '-hardware,-provider' && launch.detached),
      JSON.stringify(launches.map(flags)));
    assert.deepEqual((await lent.trace(from)).writes.slice(0, 2), ['initialize', 'session/resume']);
    assert.ok(!(await lent.logged()).some(line => line.includes('空闲存盘')));
    assert.ok(JSON.stringify(model.bodies.slice(asked)).toLowerCase().includes(NOTICE), 'a cold resume tells the model of a restart');
    assert.ok(!existsSync(join(directory, 'snapshots')));
  });

// A stand-in for the Layer (fake-layer.mjs) pinned as the Layer artifact (an executable that runs it with `answers` and `stuck`),
// at the production entry: agy's part answered, its control socket answering as `answers` says (each op: { ms, answer } after ms,
// or null: never), ignoring SIGTERM; from its `stuck`th start on, stuck before reading anything. `fake()`: its marks.
async function stalled(t, answers, stuck) {
  const lent = await lending(t, { model: false });
  const log = join(lent.directory, '..', 'fake-layer.ndjson'), artifact = join(lent.directory, '..', 'fake-layer');
  const config = JSON.stringify({ log, answers, stuck });
  await writeFile(artifact, `#!${process.execPath}\nprocess.argv.splice(2, 0, ${JSON.stringify(config)});\n` +
    `import(${JSON.stringify(new URL('./fake-layer.mjs', import.meta.url).href)});\n`, { mode: 0o755 });
  const fake = async () => existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) : [];
  const link = await lent.connect(artifact);
  await link.initialize();
  const sessionId = await link.open();
  return { lent, link, fake, sessionId };
}

test('production entry: the control socket does not answer the pause and Core lets the connection go meanwhile; the host ends the adapter\'s group at its grace and no Layer is left, though it ignores SIGTERM',
  { skip: hostedSkip, timeout: 60_000 }, async t => {
    const { lent, link, fake } = await stalled(t, { pause: null });
    await until(async () => (await fake()).some(mark => mark.op === 'pause'), 10_000);
    const closed = await link.close();
    t.diagnostic(`close 到托管退出 ${closed.ms} ms`);
    // The adapter waits for the save within its budget: the host's SIGKILL at its grace ends it and the Layer in its group.
    assert.deepEqual([closed.code, closed.signal], [null, 'SIGKILL']);
    assert.deepEqual(await leftIn(lent.directory), []);
    assert.ok((await fake()).some(mark => mark.signal === 'SIGTERM'), 'the host signalled the Layer with the adapter\'s group');
  });

test('production entry: answers that each come within the control budget but not all of them: the budget is one for all, the Layer is ended at its end, nothing saved, and the close leaves no Layer',
  { skip: hostedSkip, timeout: 60_000 }, async t => {
    const ok = answer => ({ ms: 1400, answer });
    const { lent, link, fake } = await stalled(t, { pause: ok({ ok: true, state: 'paused' }), inventory: ok(saveable),
      dump: ok({ ok: true, state: 'suspended', snapshot: { restorable: true, generation: 1, bytes: 1 } }) });
    await until(async () => (await fake()).some(mark => mark.signal === 'SIGTERM'), 15_000);
    const seen = await fake(), at = op => seen.find(mark => mark.op === op || mark.signal === op).at;
    assert.deepEqual(seen.filter(mark => mark.op).map(mark => mark.op), ['pause', 'inventory', 'dump']);
    // From the pause asked to the Layer ended: the one budget, short of the dump's answer (4.2 s).
    const spent = at('SIGTERM') - at('pause');
    assert.ok(spent >= CONTROL_MS - 100 && spent < 4200, `${spent} ms`);
    assert.ok(!existsSync(join(lent.directory, 'snapshots', 'saved.json')));
    assert.ok((await lent.logged()).some(line => new RegExp(`空闲存盘未成，结束 Layer，下一请求冷启动：控制通道 ${CONTROL_MS} 毫秒内没有应答完`).test(line)));
    const closed = await link.close();
    t.diagnostic(`close 到托管退出 ${closed.ms} ms`);
    assert.deepEqual(await leftIn(lent.directory), []);
  });

test('production entry: woken cold, the Layer is stuck before it reads anything and Core lets the connection go once the adapter\'s own initialize is written to it: the prompt\'s send and the run\'s done settle within the host\'s grace, the adapter exits 0 and no Layer is left',
  { skip: hostedSkip, timeout: 60_000 }, async t => {
    const at = answer => ({ ms: 0, answer });
    const { lent, link, fake, sessionId } = await stalled(t, { pause: at({ ok: true, state: 'paused' }), inventory: at(saveable),
      dump: at({ ok: true, state: 'suspended', snapshot: { restorable: false, generation: 1, bytes: 1, problem: 'stand-in' } }) }, 2);
    await until(async () => (await fake()).some(mark => mark.op === 'dump'), 10_000);
    // The next prompt wakes the connection: no snapshot, so a cold Layer, to which the adapter writes its own initialize first.
    const from = (await lent.marks()).length;
    link.post('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
    await until(async () => (await fake()).some(mark => mark.stdin), 10_000);
    const { launches, writes } = await lent.trace(from);
    assert.deepEqual([launches.length, writes], [1, ['initialize']]);
    const closed = await link.close();
    const seen = (await lent.marks()).slice(from), mark = test => seen.find(test);
    const term = mark(each => each.signal === 'SIGTERM'), sent = mark(each => each.send), done = mark(each => each.done), exit = mark(each => 'exit' in each);
    assert.ok(term && sent && done && exit, JSON.stringify(seen.filter(each => !each.log)));
    t.diagnostic(`SIGTERM 后 send ${sent.send}（${sent.error ?? ''}）${sent.at - term.at} ms，done ${done.at - term.at} ms，退出 ${exit.at - term.at} ms；close 到托管退出 ${closed.ms} ms`);
    // The prompt's send ends as the connection does (cancelled), and the run is done, each within the grace.
    assert.deepEqual([sent.send, sent.error], ['rejected', 'AbortError']);
    assert.ok(sent.at - term.at < TERM_GRACE && done.at - term.at < TERM_GRACE, `send ${sent.at - term.at} ms, done ${done.at - term.at} ms`);
    assert.ok(exit.at - term.at < TERM_GRACE, `${exit.at - term.at} ms`);
    assert.deepEqual([exit.exit, closed.code, closed.signal], [0, 0, null], closed.stderr);
    assert.deepEqual(await leftIn(lent.directory), []);
    assert.ok((await fake()).some(each => each.signal === 'SIGTERM'), 'the stuck Layer was ended with the adapter\'s group');
  });

test('HVF Layer with the workspace mount, of a Layer that refuses the saving flags before the session begins (one older than saving there): started again without them, the session goes on, the reason logged',
  { skip, timeout: 600_000 }, async t => {
    const logged = logs(t);
    const model = await codeModel(t);
    const profile = await profileFor(t, model, { go: false });
    const project = await fakeProject(t, { 'notes.txt': 'notes\n' });
    const directory = join(await mkdtemp(join(tmpdir(), 'agy-snapshot-older-')), 'run');
    t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
    const layer = { path: LAYER, sha256: await fileDigest(LAYER), snapshot: true };
    // What agent-layer main before HVF saving says to these flags, before any session.
    const older = (path, args, options) => args.includes('-control')
      ? spawn('/bin/sh', ['-c', 'echo "layer: -provider requires one -policy without -stream, -batch-policy or -control" >&2; exit 125'], options)
      : spawn(path, args, options);
    const link = await connect(t, { directory, layer, profile, project, start: older });
    await link.initialize();
    const sessionId = await link.open();
    assert.equal(await link.prompt(sessionId, 'Reply with exactly OK and nothing else.'), 'OK');
    await link.close();
    assert.deepEqual(link.launches.map(launch => [control(launch), launch.detached, launch.descriptors]), [[true, false, 4], [false, true, 3]]);
    assert.deepEqual(link.writes.filter(Boolean).slice(0, 2), ['initialize', 'session/new']);
    assert.match(logged.join('\n'), /空闲存盘不可用，本次冷启动不带存盘参数：-provider requires one -policy/);
    assert.match(logged.join('\n'), /空闲存盘未进行，按冷恢复结束 Layer：Layer 不接受存盘参数/);
    assert.ok(!existsSync(join(directory, 'snapshots')));
  });

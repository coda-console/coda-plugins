import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { createMockCoda, TEST_OWNER } from '../helpers/mock-coda.mjs';

const kind = 'coda/agent-runtime@1';
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const protocol = {
  name: kind,
  streams: {
    'runtime-out': { shape: 'read', input: object({ participant: uuid, connection: uuid }) },
    'runtime-in': { shape: 'write', input: object({ connection: uuid }) },
  },
  operations: { forget: { input: object({ participant: uuid }), result: object({}) } },
};
const peer = { machine: randomUUID(), role: 'backend' };
peer.device = 'backend:' + peer.machine;
const friends = { machine: TEST_OWNER, plugin: 'friends' };
const frame = value => JSON.stringify(value) + '\n';

for (const plugin of ['claude', 'antigravity']) {
  test(`${plugin} publishes its Core-owned runtime and retains the Friends entry`, { timeout: 10000 }, async t => {
    if (plugin === 'antigravity') t.mock.property(process, 'platform', 'darwin');
    else {
      const sdk = new URL('./claude/fixture-sdk.mjs', import.meta.url).href;
      const hooks = registerHooks({ resolve(specifier, context, next) {
        if (specifier === '@anthropic-ai/claude-agent-sdk' && context.parentURL?.endsWith('/claude/friend-runtime.mjs'))
          return { url: sdk, shortCircuit: true };
        return next(specifier, context);
      } });
      t.after(() => hooks.deregister());
    }
    const { activate, deactivate } = await import(`../../plugins/${plugin}/friend-runtime.mjs`);
    const manifest = JSON.parse(await readFile(new URL(`../../plugins/${plugin}/package.json`, import.meta.url)));
    const state = await mkdtemp(join(tmpdir(), plugin + '-runtime-'));
    const host = createMockCoda({ plugin: { id: plugin, state, protocols: [protocol, ...manifest.contributes.protocols] } });
    const stopped = [];
    host.coda.isolated = { async stop(input) { stopped.push(input); } };
    const nativeSession = randomUUID();
    const launches = [];
    function launch(directory, url) {
      const closed = Promise.withResolvers();
      const stdout = new PassThrough(), stderr = new PassThrough();
      const child = { stdout, stderr, exited: closed.promise, kill() { stdout.end(); closed.resolve(); } };
      child.stdin = { async write(line, callback) {
        const { method, id, params } = JSON.parse(line);
        if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
          if (method !== 'session/new') assert.equal(params.sessionId, nativeSession);
          assert.equal(params.cwd, plugin === 'claude' ? '/project' : directory);
        }
        if (id !== undefined) stdout.write(frame({ jsonrpc: '2.0', id, result: { sessionId: nativeSession } }));
        callback?.();
      } };
      launches.push({ directory, url, child });
      return child;
    }
    host.coda.spawn = (_command, args, { cwd, env }) => {
      if (args[1] === '--forget-isolated') {
        return { stdout: new PassThrough(), stderr: new PassThrough(), exited: Promise.resolve({ code: 0 }) };
      }
      return launch(cwd, env.CODA_CLAUDE_FRIEND_MCP);
    };
    const old = await activate(host.coda, { launch: async run => {
      await mkdir(run.directory, { recursive: true });
      run.cwd = run.directory;
      run.child = launch(run.directory, run.router.url);
      run.closed = run.child.exited;
      run.signal.addEventListener('abort', () => run.child.kill(), { once: true });
    } });
    t.after(async () => {
      deactivate();
      await host.close();
      await Promise.all(launches.map(({ child }) => child.exited));
      await rm(state, { recursive: true, force: true });
    });
    const participant = randomUUID(), connection = randomUUID();
    const [entry] = await host.coda.list(kind);
    assert.equal(entry.spec.isolated, true);
    const ref = { kind, id: entry.id };
    const forget = caller => host.call(ref, 'forget', { participant }, { caller });
    const command = manifest.contributes.agents[0].isolated.command;
    assert.match(command, /agent\/isolated-entry\.mjs/);
    const legacy = await host.stream({ kind: plugin + '/friend-runtime@1', id: old }, 'session',
      new Request('http://runtime/?' + new URLSearchParams({ participant, connection, grant: randomUUID(), bridge: randomUUID() })), { caller: friends });
    const legacyRead = readFrames(legacy.body);
    assert.deepEqual((await legacyRead.next()).value, { ready: true });
    await legacyRead.return();

    for (const caller of [{ friend: {} }, { ...peer, role: 'client' }, { machine: TEST_OWNER, plugin: 'other' }])
      await assert.rejects(forget(caller), { code: 'forbidden' });
    assert.equal(stopped.length, 0);

    const scope = JSON.stringify(['core', peer.machine, entry.id]);
    const directory = join(state, 'isolated-sessions', createHash('sha256').update(scope).digest('hex'), participant);
    await mkdir(directory, { recursive: true });
    host.coda.isolated.stop = async input => {
      assert.ok((await stat(directory)).isDirectory());
      stopped.push(input);
    };
    const core = { machine: peer.machine, plugin: 'coda' };
    assert.deepEqual(await forget(core), {});
    assert.deepEqual(stopped, [{ runtime: entry.id, scope, participant }]);
    await assert.rejects(stat(directory), { code: 'ENOENT' });
  });
}

test('Claude forget removes the SDK transcript for the isolated directory only', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-isolated-transcript-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const entry = fileURLToPath(new URL('../../plugins/claude/agent/entry.mjs', import.meta.url));
  async function fixture(name) {
    const cwd = join(root, name), sessionId = randomUUID();
    const project = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(cwd);
    await mkdir(project, { recursive: true });
    const transcript = join(project, sessionId + '.jsonl');
    await writeFile(transcript, frame({ type: 'user', uuid: randomUUID(), sessionId, cwd,
      timestamp: new Date().toISOString(), message: { role: 'user', content: 'fixture' } }));
    return { cwd, transcript };
  }
  const own = await fixture('own'), other = await fixture('other');
  for (let replay = 0; replay < 2; replay++) {
    await promisify(execFile)(process.execPath, [entry, '--forget-isolated'], {
      cwd: own.cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: config },
    });
    await assert.rejects(stat(own.transcript), { code: 'ENOENT' });
    assert.ok((await stat(other.transcript)).isFile());
  }
});

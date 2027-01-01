// From Coda's backend/test/codex-process-exit.test.mjs at ef1d2311, as plain node:test. Its case of an app-server dying
// mid-turn, through Coda's backend, stays in Coda.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentProcess } from '../../helpers/agent.mjs';
import { followCodexProcessExit } from '../../../plugins/codex/agent/process-exit.mjs';
import { CodexWaits } from '../../../plugins/codex/agent/waits.mjs';
import { agentValueProblem } from '@coda-console/protocol/agent';
import { pluginDir, resolveFrom } from '../plugin.mjs';

const fixture = fileURLToPath(new URL('./app-server-fixture.mjs', import.meta.url));
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;

// The category of the error as the protocol checks it; no `input` is said.
const ended = error => {
  const failure = error.data?._meta?.coda?.failure;
  assert.equal(agentValueProblem('failure.json', failure, 'failure'), null);
  assert.deepEqual(failure, { kind: 'session_ended' });
};

const bundle = await readFile(resolveFrom('codex', '@agentclientprotocol/codex-acp'), 'utf8');

test('an update of the same session before the process ends does not make the prompt\'s input accepted', () => {
  const waits = new CodexWaits();
  waits.fromCoda({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'root', prompt: [] } });
  waits.fromAgent({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'root:generation:2', update: { sessionUpdate: 'session_info_update', title: 'renamed' } } });
  waits.fromAgent({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'root:generation:2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } });
  const [answer] = waits.fail('gone');
  ended(answer.error);
});

test('the patch fails loudly once the locked adapter changes', () => {
  assert.match(followCodexProcessExit(bundle), /ending the adapter with it/);
  assert.doesNotMatch(followCodexProcessExit(bundle), /^#!/m);
  assert.throws(() => followCodexProcessExit(bundle.replace('void this.finishAllAsyncTasks("failed", "after the Codex process exited");', 'changed();')), /no longer matches/);
  assert.throws(() => followCodexProcessExit(bundle.replace('this.getRecentStderr = ', 'this.recentStderr = ')), /no longer matches/);
});

test('turns waiting on the Codex process are answered with how it ended, and its own late answers are dropped', () => {
  const waits = new CodexWaits();
  waits.fromCoda({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'root', prompt: [] } });
  waits.fromCoda({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/', mcpServers: [] } });
  const [answer] = waits.fail('gone');
  assert.deepEqual([answer.id, answer.error.code, answer.error.message], [1, -32603, 'gone']);
  ended(answer.error);
  assert.deepEqual(waits.fail('gone'), []);
  assert.deepEqual(waits.fromAgent({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Connection is disposed' } }), []);
});

test('the one turn that waits on the process carries what the session used; with nothing used the error is as it was', () => {
  const waits = new CodexWaits(), usage = { totalTokens: 11, inputTokens: 10, outputTokens: 1 };
  waits.fromCoda({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'root', prompt: [] } });
  const [answer] = waits.fail('gone', sessionId => sessionId === 'root' ? usage : null);
  assert.deepEqual(answer.error.data, { _meta: { coda: { failure: { kind: 'session_ended' }, usage } } });
  waits.fromCoda({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'root', prompt: [] } });
  assert.deepEqual(waits.fail('gone', () => null)[0].error.data, { _meta: { coda: { failure: { kind: 'session_ended' } } } });
});

test('what no prompt waiting on the process is there to carry is told once in a report that begins no wait', () => {
  const waits = new CodexWaits(), usage = { totalTokens: 11, inputTokens: 10, outputTokens: 1 };
  let left = usage;
  const take = sessionId => { const used = sessionId === 'root' ? left : null; left = null; return used; };
  assert.deepEqual(waits.fail('gone', take), [], 'no session');
  left = usage; waits.root = 'root';
  const [{ params: { waitId, ...params }, ...said }, ...rest] = waits.fail('gone', take);
  assert.deepEqual([said, params, rest], [{ jsonrpc: '2.0', method: '_coda/wait' }, { sessionId: 'root', state: 'done', usage }, []]);
  assert.ok(waitId);
  assert.deepEqual(waits.fail('gone', take), []);
  left = usage;
  waits.fromCoda({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'root', prompt: [] } });
  assert.deepEqual(waits.fail('gone', take).map(({ id, error }) => [id, error?.data._meta.coda.usage]), [[1, usage]]);
});

for (const sealed of [false, true]) test(`a Codex process that ends at rest tells what a subagent used since the answer${sealed ? ', the sealed entry\'s too' : ''}`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-exit-')), codex = join(root, 'codex');
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
  await writeFile(join(root, 'died'), '');
  const script = `import { startIsolatedAcp } from '${new URL('../../../plugins/codex/agent/sealed-entry.mjs', import.meta.url)}';
    await startIsolatedAcp({ root: process.cwd(), workspace: '/workspace/view/ws', mounted: true, lend: {},
      launch: { command: process.execPath, args: ['--import', 'data:text/javascript,process.send({})', ${JSON.stringify(fixture)}], env: process.env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] } });`;
  const reports = [], peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${sealed ? `--input-type=module -e ${quote(script)}` : quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...process.env, FAKE_CODEX_TOKENS: '2', FAKE_CODEX_THREAD: '01a2cbe8-7dca-7370-b23c-12cc8f3482af', FAKE_CODEX_STATE: root, HOME: root, ...(sealed ? { CODEX_HOME: root } : { CODEX_PATH: codex, CODEX_HOME: join(root, 'home') }) },
    onMessage: message => { if (message.params?.usage) reports.push([message.method, message.params.state, message.params.sessionId, message.params.usage.totalTokens]); } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { result: { sessionId } } = await request('session/new', { cwd: root, mcpServers: [] });
  const reply = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'late children' }] });
  assert.equal(reply.result?.usage.totalTokens, 60, JSON.stringify(reply));
  const closed = once(peer.child, 'close');
  for (const name of ['answered', 'end']) await writeFile(join(root, name), '');
  await closed;
  assert.deepEqual(reports, [['_coda/wait', 'done', sessionId, 30]]);
});

test('a Codex process that ends in a turn is told with what that turn used', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-exit-')), codex = join(root, 'codex');
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...process.env, FAKE_CODEX_EXIT: '7', FAKE_CODEX_TOKENS: '2', FAKE_CODEX_STATE: root, CODEX_PATH: codex, CODEX_HOME: join(root, 'home') } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const session = await request('session/new', { cwd: root, mcpServers: [] });
  const reply = await request('session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'original task' }] });
  ended(reply.error);
  const { usage } = reply.error.data._meta.coda;
  assert.deepEqual([usage.totalTokens, usage.inputTokens, usage.outputTokens, usage.cachedReadTokens], [60, 30, 20, 10]);
});

for (const [name, exit, how, say] of [['a non-zero exit code', '7', /退出码 7[\s\S]*fake codex: boom/], ['a signal', 'SIGKILL', /被信号 SIGKILL 终止/], ['exit code 0', '0', /退出码 0/],
  ['a signal after the turn said something', 'SIGKILL', /被信号 SIGKILL 终止/, '1']])
  test(`the turn error and the plugin's stderr say how the Codex process ended: ${name}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'codex-exit-')), codex = join(root, 'codex');
    await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
    const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
      env: { ...process.env, FAKE_CODEX_EXIT: exit, ...(say ? { FAKE_CODEX_SAY: say } : {}), FAKE_CODEX_STATE: root, CODEX_PATH: codex, CODEX_HOME: join(root, 'home') },
      // What the turn said, said: only then is the Codex process killed, so the entry has heard it before the process ends.
      onMessage: message => { if (say && message.params?.update?.content?.text === 'working') process.kill(Number(readFileSync(join(root, 'pid'), 'utf8')), exit); } });
    t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
    const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
    await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const session = await request('session/new', { cwd: root, mcpServers: [] });
    const reply = await request('session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'original task' }] });
    assert.equal(reply.error?.code, -32603, JSON.stringify(reply));
    assert.match(reply.error.message, how);
    ended(reply.error);
    await peer.exited;
    assert.match(peer.stderr, how);
  });

test('the Codex process ending as Coda\'s input closes is not an unexpected end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-exit-')), codex = join(root, 'codex');
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...process.env, FAKE_CODEX_STATE: root, CODEX_PATH: codex, CODEX_HOME: join(root, 'home') } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  await peer.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeout: 10_000 });
  await peer.request('session/new', { cwd: root, mcpServers: [] }, { timeout: 10_000 });
  peer.child.stdin.end();
  await peer.exited;
  assert.doesNotMatch(peer.stderr, /意外退出/);
});

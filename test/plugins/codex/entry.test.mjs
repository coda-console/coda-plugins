// From Coda's backend/test/codex-entry.test.mjs at ef1d2311, as plain node:test. Its case through the real codex-acp and
// Coda's backend stays in Coda.
// The Codex entry (plugins/codex/agent/): what codex-acp says in AIR of its subagents and background commands is said to Coda
// as waits (docs/agent-protocol.md「_coda/wait」), a continued subagent stays one session, and Coda's stop of a wait is asked
// of codex-acp the AIR way. End to end, the real codex-acp with its patches talks to a fixture app-server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexWaits } from '../../../plugins/codex/agent/waits.mjs';

const update = (sessionId, u) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const waitsSaid = messages => messages.filter(m => m.method === '_coda/wait').map(m => m.params);

test('Coda is told the entry reports its waits, and codex-acp is asked for subagent sessions and background commands', () => {
  const waits = new CodexWaits();
  const [initialize] = waits.fromCoda({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { _meta: { coda: { waits: {} } } } } }).agent;
  assert.deepEqual(initialize.params.clientCapabilities._meta, { coda: { waits: {} }, jetbrains: { air: { version: 1, capabilities: ['nativeSubagentSessions', 'asyncTasks'] } } });
  const [answer] = waits.fromAgent({ jsonrpc: '2.0', id: 0, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  assert.deepEqual(answer.result.agentCapabilities, { loadSession: true, sessionCapabilities: { systemPrompt: {} }, _meta: { coda: { waits: {} } } });
});

test('the handshake names the Codex it runs, not codex-acp', () => {
  const waits = new CodexWaits({ agentInfo: { name: 'codex', version: '0.162.1' } });
  waits.fromCoda({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
  const [answer] = waits.fromAgent({ jsonrpc: '2.0', id: 0, result: { protocolVersion: 1, agentInfo: { name: '@agentclientprotocol/codex-acp', version: '1.12.0' } } });
  assert.deepEqual(answer.result.agentInfo, { name: 'codex', version: '0.162.1' });
});

test('subagents and background commands are waits; a continued subagent is a new wait of the same child session', () => {
  const waits = new CodexWaits();
  waits.fromCoda({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/', mcpServers: [] } });
  waits.fromAgent({ jsonrpc: '2.0', id: 1, result: { sessionId: 'root' } });
  // No turn of Coda's is going, so the command is told as not awaited.
  const said = [
    update('root', { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child', name: '检查', task: '检查目录', capabilities: {} }),
    update('child', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '在查' } }),
    update('root', { sessionUpdate: 'subagent_state_update', subagentSessionId: 'child', state: 'completed' }),
    update('root', { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child:generation:2', name: '检查', task: '再查', capabilities: {} }),
    update('child:generation:2', { sessionUpdate: 'tool_call', toolCallId: 't', title: 'ls', status: 'in_progress' }),
    update('root', { sessionUpdate: 'subagent_state_update', subagentSessionId: 'child:generation:2', state: 'disconnected' }),
    update('root', { sessionUpdate: 'tool_call_update', toolCallId: 'cmd', _meta: { jetbrains: { air: { version: 1, asyncTasks: { backgrounded: true } } } } }),
    update('root', { sessionUpdate: 'async_task_spawned', asyncTaskId: 'cmd', name: 'npm test', taskType: 'shell', showInTranscript: false, canStop: true, toolCallId: 'cmd' }),
    update('root', { sessionUpdate: 'async_task_progress', asyncTaskId: 'cmd', summary: '…' }),
    update('root', { sessionUpdate: 'async_task_state_update', asyncTaskId: 'cmd', state: 'running' }),
    update('root', { sessionUpdate: 'async_task_state_update', asyncTaskId: 'cmd', state: 'stopped' }),
  ].flatMap(message => waits.fromAgent(message));
  assert.deepEqual(waitsSaid(said), [
    { sessionId: 'root', waitId: 'child', kind: 'subagent', state: 'waiting', title: '检查', detail: '检查目录', childSessionId: 'child', stoppable: false },
    { sessionId: 'root', waitId: 'child', state: 'done' },
    { sessionId: 'root', waitId: 'child:generation:2', kind: 'subagent', state: 'waiting', title: '检查', detail: '再查', childSessionId: 'child', stoppable: false },
    { sessionId: 'root', waitId: 'child:generation:2', state: 'failed' },
    { sessionId: 'root', waitId: 'cmd', kind: 'task', state: 'waiting', title: 'npm test', stoppable: true, awaited: false, toolCallId: 'cmd' },
    { sessionId: 'root', waitId: 'cmd', state: 'cancelled' },
  ]);
  // Nothing of AIR reaches Coda, and every session it names is the one Coda knows.
  const updates = said.filter(m => m.method === 'session/update');
  assert.deepEqual(updates.map(m => [m.params.sessionId, m.params.update.sessionUpdate]), [['child', 'agent_message_chunk'], ['child', 'tool_call'], ['root', 'tool_call_update']]);
  assert.deepEqual(updates[2].params.update._meta, { jetbrains: { air: { version: 1 } } });
  const asked = waits.fromAgent({ jsonrpc: '2.0', id: 9, method: 'session/request_permission', params: { sessionId: 'child:generation:2', toolCall: { toolCallId: 't' }, options: [] } });
  assert.equal(asked[0].params.sessionId, 'child');
});

for (const opened of ['session/load', 'session/resume']) test(`a stop of a command is asked of the session that keeps it, opened by ${opened}; one of nothing stoppable is refused`, () => {
  const waits = new CodexWaits();
  waits.fromCoda({ jsonrpc: '2.0', id: 1, method: opened, params: { sessionId: 'root', cwd: '/', mcpServers: [] } });
  waits.fromAgent(update('child', { sessionUpdate: 'async_task_spawned', asyncTaskId: 'child:cmd', name: 'sleep', taskType: 'shell', showInTranscript: false, canStop: true }));
  waits.fromAgent(update('root', { sessionUpdate: 'subagent_spawned', subagentSessionId: 'kept', name: 'k', task: 't', capabilities: { cancel: true } }));
  const stop = waits.fromCoda({ jsonrpc: '2.0', id: 'stop-1', method: '_coda/wait/stop', params: { sessionId: 'child', waitId: 'child:cmd' } });
  assert.deepEqual(stop, { agent: [{ jsonrpc: '2.0', id: 'stop-1', method: '_session/async_task/stop', params: { sessionId: 'root', asyncTaskId: 'child:cmd' } }], coda: [] });
  assert.deepEqual(waits.fromAgent({ jsonrpc: '2.0', id: 'stop-1', result: { stopped: true } }), [{ jsonrpc: '2.0', id: 'stop-1', result: {} }]);
  assert.deepEqual(waits.fromCoda({ jsonrpc: '2.0', id: 'stop-2', method: '_coda/wait/stop', params: { sessionId: 'root', waitId: 'kept' } }),
    { agent: [{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'kept' } }], coda: [{ jsonrpc: '2.0', id: 'stop-2', result: {} }] });
  const refused = waits.fromCoda({ jsonrpc: '2.0', id: 'stop-3', method: '_coda/wait/stop', params: { sessionId: 'root', waitId: 'unknown' } });
  assert.deepEqual([refused.agent, refused.coda[0].error.code], [[], -32602]);
});

for (const method of ['session/load', 'session/resume']) test(`a session that did not open by ${method} leaves the stops with the one still open; one that did takes them`, () => {
  const waits = new CodexWaits();
  const open = (id, sessionId, answer) => {
    waits.fromCoda({ jsonrpc: '2.0', id, method, params: { sessionId, cwd: '/', mcpServers: [] } });
    waits.fromAgent({ jsonrpc: '2.0', id, ...answer });
  };
  const stopped = (id, sessionId) => {
    waits.fromAgent(update(sessionId, { sessionUpdate: 'async_task_spawned', asyncTaskId: id, name: 'sleep', taskType: 'shell', showInTranscript: false, canStop: true }));
    return waits.fromCoda({ jsonrpc: '2.0', id: `stop-${id}`, method: '_coda/wait/stop', params: { sessionId, waitId: id } }).agent[0].params.sessionId;
  };
  open(1, 'a', { result: {} });
  open(2, 'b', { error: { code: -32603, message: 'no rollout found' } });
  assert.equal(stopped('cmd-1', 'a'), 'a');
  open(3, 'b', { result: {} });
  assert.equal(stopped('cmd-2', 'b'), 'b');
});

test('a consumer of the space\'s hosting refuses a Codex program of its own (`CODEX_PATH`), runs nothing and says why', t => {
  const dir = mkdtempSync(join(tmpdir(), 'coda-codex-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ran = join(dir, 'ran'), program = join(dir, 'codex');
  writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\necho 'codex-cli 9.9.9'\n`, { mode: 0o755 });
  const entry = fileURLToPath(new URL('../../../plugins/codex/agent/entry.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [entry], { input: '', encoding: 'utf8', timeout: 10_000,
    env: { PATH: process.env.PATH, CODA_PLUGIN_STATE: dir, CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.accountHosting': 'remote' }), CODEX_PATH: program } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /远端集中托管模式不支持自定义 CODEX_PATH，请移除该环境变量后重试/);
  assert.equal(existsSync(ran), false, 'the program given was never run');
});

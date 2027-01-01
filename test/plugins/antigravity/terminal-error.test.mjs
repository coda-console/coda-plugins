// A final upstream error agy tells as one agent_message_chunk "⚠ STATUS (code N): ..." in a running prompt, and then answers `end_turn`:
// the entry holds the chunk back and turns the answer into that error; any other progress lets the chunk through as it came.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentValueProblem } from '@coda-console/protocol/agent';
import { AgentProcess } from '../../helpers/agent.mjs';
import { manifest } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { failedError, serverNotice, terminalErrorNotice } from '../../../plugins/antigravity/agent/failure.mjs';
import { session as fakeSession } from './ids.mjs';

const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const NOT_FOUND = 'NOT_FOUND (code 404): Requested entity was not found.';
const CAPACITY = 'UNAVAILABLE (code 503): No capacity available for model gemini-4-carbon-high on the server';
const QUOTING = 'NOT_FOUND (code 404): the model said UNAVAILABLE (code 503): try later';
const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const notice = error => chunk(`\n⚠ ${error}\n`);
const thought = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } };
const tool = (sessionUpdate, status) => ({ sessionUpdate, toolCallId: 'c1', status, kind: 'execute', title: 'ls' });
const usage = { sessionUpdate: 'usage_update', used: 10, size: 100 };
const retry = chunk('\n⚠ API error (attempt 1): request failed: stream idle timeout (5m0s)\n');
// The entry's stderr is a pipe of its own: what it wrote before the answer may not have been read yet.
async function stderr(p, pattern) {
  for (const end = Date.now() + 3000; !pattern.test(p.stderr) && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(p.stderr, pattern);
}
const label = message => {
  if (message.method !== 'session/update') return message.method;
  const update = message.params.update;
  return update.sessionUpdate === 'agent_message_chunk' ? `text:${update.content.text}` : update.status ? `${update.sessionUpdate}:${update.status}` : update.sessionUpdate;
};

// A fake agy session whose next prompt sends `updates` and then answers (`end_turn`, the `stopReason` of the prompt, or the JSON-RPC `error`).
async function turn(t, updates, { error } = {}) {
  const messages = [];
  const home = mkdtempSync(join(tmpdir(), 'antigravity-terminal-'));
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(join(home, '.local/bin/agy'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL('./fixture.mjs', import.meta.url)))}\n`, { mode: 0o755 });
  const p = new AgentProcess({ onMessage: m => messages.push(m), command: manifest('antigravity').contributes.agents[0].command, cwd: home,
    env: { ...process.env, HOME: home, CODA_TOOLS: JSON.stringify({ agy: join(home, '.local/bin/agy') }), CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity'), FAKE_AGY_TURN: JSON.stringify({ updates, error }) } });
  t.after(async () => { await p.terminate(1500); p.kill(); rmSync(home, { recursive: true, force: true }); });
  const request = async (method, params) => (await p.request(method, params, { timeout: 5000 })).result;
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await request('session/new', { cwd: '/work', mcpServers: [] });
  assert.equal(sessionId, fakeSession(1));
  const prompt = (params = {}) => p.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }], ...params }, { timeout: 5000 });
  return { p, messages, request, sessionId, prompt, seen: () => messages.map(label) };
}

test('a colon followed by end_turn finishes the original prompt without asking agy again', async t => {
  const { prompt, seen, sessionId } = await turn(t, [chunk('请拍板议题 2 的方向'), chunk('：'), usage]);
  const { result } = await prompt();
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(result.received, { sessionId, prompt: [{ type: 'text', text: 'go' }] });
  assert.deepEqual(seen(), ['text:请拍板议题 2 的方向', 'text:：', 'usage_update']);
});

test('the notice is told from an agent message that is exactly that one line, with a 4xx or 5xx code', () => {
  const message = text => ({ method: 'session/update', params: { sessionId: 's', update: chunk(text) } });
  assert.equal(terminalErrorNotice(message(`\n⚠ ${NOT_FOUND}\n`)), NOT_FOUND);
  assert.equal(terminalErrorNotice(message(`⚠ ${CAPACITY}`)), CAPACITY);
  for (const text of [`⚠ ${NOT_FOUND}\nmore`, `before\n⚠ ${NOT_FOUND}`, `before ⚠ ${NOT_FOUND}`, '⚠ FOUND (code 302): x', '⚠ NOT_FOUND (code 600): x', '⚠ NOT_FOUND (code 404):', '⚠ NOT_FOUND (code 404): ',
    '⚠ not_found (code 404): x', '⚠ API error (attempt 1): x', NOT_FOUND, `⚠ ${NOT_FOUND} y`, '']) assert.equal(terminalErrorNotice(message(text)), null, JSON.stringify(text));
  assert.equal(terminalErrorNotice({ method: 'session/update', params: { update: { ...thought, content: { type: 'text', text: `⚠ ${NOT_FOUND}` } } } }), null);
  assert.equal(terminalErrorNotice({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 7 } } } }), null);
  assert.equal(terminalErrorNotice({ id: 1, result: {} }), null);
  const quota = 'Individual quota reached. Please upgrade your subscription to increase your limits.';
  const timed = quota + ' Resets in 137h33m39s.';
  assert.equal(terminalErrorNotice(message(`\n⚠ ${timed}\n`)), timed);
  assert.deepEqual(failedError(timed, { now: 0 }).data._meta.coda.failure, { kind: 'quota_exhausted', resetAt: '1970-01-06T17:33:39.000Z' });
  assert.deepEqual(failedError('RESOURCE_EXHAUSTED (code 429): ' + quota).data._meta.coda.failure, { kind: 'quota_exhausted' });
  assert.equal(failedError('RESOURCE_EXHAUSTED (code 429): Too many requests').data, undefined);
  assert.deepEqual(failedError(` \n${NOT_FOUND} \n`).data._meta.coda.failure, { kind: 'service_unavailable', input: 'accepted' });
  assert.deepEqual(failedError(CAPACITY).data._meta.coda.failure, { kind: 'service_unavailable', input: 'accepted' });
  assert.deepEqual([serverNotice(CAPACITY), serverNotice(NOT_FOUND), serverNotice(QUOTING)], [true, false, false]);
  assert.equal(failedError(QUOTING, { server: false }).data, undefined);
  assert.notEqual(failedError(QUOTING).data, undefined, 'a transcript error is still told from its whole text');
});

test('the transient 404 after a completed tool is a service failure; the tool and the earlier text stay, the chunk is not told', async t => {
  const { prompt, seen, p } = await turn(t, [chunk('Looking.'), tool('tool_call', 'in_progress'), tool('tool_call_update', 'completed'), notice(NOT_FOUND)]);
  const { result, error } = await prompt();
  assert.equal(result, undefined);
  assert.deepEqual([error.code, error.message, error.data._meta.coda.failure], [-32603, NOT_FOUND, { kind: 'service_unavailable', input: 'accepted' }]);
  assert.deepEqual(seen(), ['text:Looking.', 'tool_call:in_progress', 'tool_call_update:completed']);
  await stderr(p, /NOT_FOUND/);
});

test('other 4xx notices remain plain errors, even when quoting a 5xx', async t => {
  for (const text of ['PERMISSION_DENIED (code 403): Access denied.', 'NOT_FOUND (code 404): Model not found.', `${NOT_FOUND} More details.`, QUOTING]) {
    const { prompt } = await turn(t, [notice(text)]);
    const { error } = await prompt();
    assert.deepEqual([error.code, error.message, error.data], [-32603, text, undefined]);
  }
});

test('a 503 after a completed tool is a service failure whose input was accepted', async t => {
  const { prompt, seen } = await turn(t, [tool('tool_call', 'in_progress'), tool('tool_call_update', 'completed'), notice(CAPACITY)]);
  const { result, error } = await prompt();
  const failure = error.data?._meta?.coda?.failure;
  assert.equal(result, undefined);
  assert.equal(agentValueProblem('failure.json', failure, 'failure'), null);
  assert.deepEqual([error.code, error.message, failure], [-32603, CAPACITY, { kind: 'service_unavailable', input: 'accepted' }]);
  assert.deepEqual(seen(), ['tool_call:in_progress', 'tool_call_update:completed']);
});

test('what follows the held chunk lets it through, in order, and the turn ends well', async t => {
  const permission = { method: 'session/request_permission', id: 'perm-1', params: { sessionId: fakeSession(1), toolCall: { toolCallId: 'c1' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] } };
  const followers = [chunk('The answer.'), thought, tool('tool_call', 'in_progress'), tool('tool_call_update', 'completed'), { sessionUpdate: 'plan', entries: [] }, retry, permission];
  for (const follower of followers) {
    const { prompt, seen, messages } = await turn(t, [notice(NOT_FOUND), follower]);
    const reply = await prompt();
    assert.equal(reply.result.stopReason, 'end_turn', JSON.stringify(follower));
    assert.equal(reply.error, undefined);
    const next = follower === retry ? [] : [label(follower.method ? follower : { method: 'session/update', params: { update: follower } })];
    assert.deepEqual(seen(), [`text:\n⚠ ${NOT_FOUND}\n`, ...next], JSON.stringify(follower));
    assert.equal(messages.length, next.length + 1);
  }
});

test('two chunks in a row: the first goes on, the second is the error', async t => {
  const { prompt, seen } = await turn(t, [notice(CAPACITY), notice(NOT_FOUND)]);
  const { result, error } = await prompt();
  assert.equal(result, undefined);
  assert.equal(error.message, NOT_FOUND);
  assert.deepEqual(seen(), [`text:\n⚠ ${CAPACITY}\n`]);
});

test('a usage update between the chunk and end_turn does not keep it from being the error; text after it lets the chunk through', async t => {
  const failed = await turn(t, [notice(NOT_FOUND), usage]);
  assert.equal((await failed.prompt()).error.message, NOT_FOUND);
  assert.deepEqual(failed.seen(), ['usage_update']);
  const titled = await turn(t, [notice(NOT_FOUND), { sessionUpdate: 'session_info_update', title: 'A title' }]);
  assert.equal((await titled.prompt()).error.message, NOT_FOUND);
  assert.deepEqual(titled.seen(), ['session_info_update']);
  const spoke = await turn(t, [notice(NOT_FOUND), usage, chunk('done')]);
  assert.equal((await spoke.prompt()).result.stopReason, 'end_turn');
  assert.deepEqual(spoke.seen(), ['usage_update', `text:\n⚠ ${NOT_FOUND}\n`, 'text:done'], 'the usage update does not wait for the chunk');
});

test('a session/load replay, with no prompt running, tells the chunk on; the next turn is not touched', async t => {
  const { request, sessionId, seen, prompt } = await turn(t, []);
  await request('session/load', { cwd: '/work', mcpServers: [], sessionId });
  await request('fake/updates', { sessionId, updates: [notice(NOT_FOUND)] });
  assert.deepEqual(seen(), [`text:\n⚠ ${NOT_FOUND}\n`]);
  assert.equal((await prompt()).result.stopReason, 'end_turn');
  assert.deepEqual(seen(), [`text:\n⚠ ${NOT_FOUND}\n`]);
});

test('text that is not exactly that one line is the answer: told on, and the turn ends well', async t => {
  for (const text of [`⚠ ${NOT_FOUND}\nsecond line`, `The tool said:\n⚠ ${NOT_FOUND}\nso I stopped.`, '⚠ FOUND (code 302): moved', '⚠ NOT_FOUND (code 600): x', '⚠ API error: x']) {
    const { prompt, seen } = await turn(t, [chunk(text)]);
    assert.equal((await prompt()).result.stopReason, 'end_turn', JSON.stringify(text));
    assert.deepEqual(seen(), [`text:${text}`]);
  }
});

test('a turn that does not end with end_turn lets the chunk through: cancelled as it came, a JSON-RPC error with the chunk dropped', async t => {
  const stopped = await turn(t, [notice(NOT_FOUND)]);
  assert.equal((await stopped.prompt({ stopReason: 'cancelled' })).result.stopReason, 'cancelled');
  assert.deepEqual(stopped.seen(), [`text:\n⚠ ${NOT_FOUND}\n`]);
  const broken = await turn(t, [notice(NOT_FOUND)], { error: { code: -32000, message: 'boom' } });
  const failed = await broken.prompt();
  assert.deepEqual([failed.error.code, failed.error.message], [-32000, 'boom']);
  assert.deepEqual(broken.seen(), []);
});

const NETWORK = 'There was a network issue connecting to the server, please try again.';

test('the network sentence without a status code is told from a message that is exactly that sentence, with or without the warning sign', () => {
  const message = text => ({ method: 'session/update', params: { sessionId: 's', update: chunk(text) } });
  for (const text of [NETWORK, `⚠ ${NETWORK}`, `\n⚠ ${NETWORK}\n`, `⚠${NETWORK}`]) assert.equal(terminalErrorNotice(message(text)), NETWORK, JSON.stringify(text));
  for (const text of [`${NETWORK} Retrying.`, `⚠ ${NETWORK}\nmore`, `before\n⚠ ${NETWORK}`, `He wrote: ${NETWORK}`, `"${NETWORK}"`, `⚠ ${NETWORK.slice(0, -1)}`,
    `⚠ ⚠ ${NETWORK}`, NETWORK.toUpperCase()]) assert.equal(terminalErrorNotice(message(text)), null, JSON.stringify(text));
  const failed = failedError(NETWORK, { server: serverNotice(NETWORK) });
  assert.deepEqual(failed, { code: -32603, message: NETWORK }, 'an ordinary failure: no service_unavailable, so nothing waits and retries');
});

test('the network sentence after a completed tool is a plain error at once; the earlier text and the tool stay', async t => {
  const { prompt, seen, p } = await turn(t, [chunk('Looking.'), tool('tool_call', 'in_progress'), tool('tool_call_update', 'completed'), notice(NETWORK)]);
  const { result, error } = await prompt();
  assert.equal(result, undefined);
  assert.deepEqual([error.code, error.message, error.data], [-32603, NETWORK, undefined]);
  assert.deepEqual(seen(), ['text:Looking.', 'tool_call:in_progress', 'tool_call_update:completed']);
  await stderr(p, /network issue/);
});

test('the network sentence quoted in a longer answer, or followed by more, is the answer', async t => {
  for (const text of [`The upstream said "${NETWORK}"`, `⚠ ${NETWORK}\nsecond line`]) {
    const { prompt, seen } = await turn(t, [chunk(text)]);
    assert.equal((await prompt()).result.stopReason, 'end_turn', JSON.stringify(text));
    assert.deepEqual(seen(), [`text:${text}`]);
  }
  const later = await turn(t, [chunk(`⚠ ${NETWORK}`), chunk('The answer.')]);
  assert.equal((await later.prompt()).result.stopReason, 'end_turn');
  assert.deepEqual(later.seen(), [`text:⚠ ${NETWORK}`, 'text:The answer.']);
});

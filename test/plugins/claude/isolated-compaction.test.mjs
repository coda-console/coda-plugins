// An isolated session of the locked SDK/CLI against a local model: it compacts when Coda asks, and runs no other command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { resolveFrom } from '../plugin.mjs';

const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
const messages = text => ({ prompt: [{ type: 'text', text }] });

test('the native CLI of an isolated session compacts as Coda asks, and gives any other command to the model as text', { timeout: 120_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'claude-isolated-compaction-')), requests = [], updates = [];
  let hold;
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(raw);
    // The session's own requests carry Claude Code's whole system prompt; those that work out its title a line or two.
    const own = JSON.stringify(payload.system ?? '').length > 5000;
    if (own) requests.push(JSON.stringify(payload.messages.findLast(message => message.role === 'user').content));
    if (own) await hold?.promise;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: `msg-${requests.length}-${Date.now()}`, type: 'message', role: 'assistant', model: payload.model,
      content: [], stop_reason: null, usage: { input_tokens: 5000, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '<summary>first words, summed up</summary>' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
    event('message_stop', {}); response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const environment = async () => ({ PATH: process.env.PATH, ANTHROPIC_API_KEY: 'fixture', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' });
  const session = new ClaudeSession({ sdk, env: { ...process.env, CODA_PLUGIN_STATE: directory }, environment, titleWaitMs: 100,
    borrowed: { directory, login: async () => 'fixture', server: { type: 'http', url: 'http://127.0.0.1:9/token' }, isolated: { signal: new AbortController().signal } } });
  t.after(() => session.close());
  session.client = { notify: async (method, { update }) => { if (update) updates.push(update); } };
  const { sessionId } = await session.open({ cwd: '/project', _meta: { coda: { friendMcpNames: [] } } });
  const turn = async text => { const before = requests.length; const { stopReason } = await session.prompt(messages(text)); assert.equal(stopReason, 'end_turn'); return requests.slice(before); };

  assert.equal((await turn('first words')).length, 1);
  // Each reaches the model, where Claude Code's own command would have answered without it.
  for (const text of ['/context', ' /model opus', '/init', '/mcp']) {
    const asked = await turn(text);
    assert.equal(asked.length, 1, text);
    assert.ok(asked[0].includes(text.trim()), asked[0]);
  }
  // One sent into a turn, too: left to a turn of its own, or taken into the one going.
  hold = Promise.withResolvers();
  const before = requests.length, active = session.prompt(messages('and more'));
  while (requests.length === before) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(session.steer(messages('/context')), { outcome: 'injected' });
  hold.resolve(); hold = null;
  assert.equal((await active).stopReason, 'end_turn');
  assert.ok(requests.at(-1).includes('/context'), requests.at(-1));

  while (session.sessionState({ sessionId }).execution !== 'idle') await new Promise(resolve => setTimeout(resolve, 10));
  const { compacted, before: carried, after, reason } = await session.compact({ sessionId });
  assert.equal(compacted, true, reason);
  assert.ok(carried > after, `${carried} → ${after}`);
  assert.deepEqual(updates.filter(update => update.sessionUpdate === 'compaction_update').map(update => update.status), ['in_progress', 'completed']);
  assert.ok(updates.findLast(update => update.sessionUpdate === 'usage_update')._meta.coda.compactedAt);
  assert.equal((await turn('goes on')).length, 1);
});

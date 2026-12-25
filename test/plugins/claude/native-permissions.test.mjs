// The locked SDK/CLI against a local model: native permission and question control requests must still reach Coda.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { resolveFrom } from '../plugin.mjs';

const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);

// A session of the locked SDK/CLI, its model a local one: `reply(payload, result)` is the content block it answers a request
// with, `result` the tool result the request brings; `card(method, params)` is Coda's answer to what it is asked.
async function nativeSession(t, { reply, card, permissions }) {
  const root = await mkdtemp(join(tmpdir(), 'coda claude native permissions '));
  const config = join(root, 'config'), cwd = join(root, 'work');
  await mkdir(config); await mkdir(cwd);
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (request.url.startsWith('/models')) return response.end(JSON.stringify({ data: [{ id: 'fake/permissions' }] }));
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(raw), last = payload.messages.findLast(message => message.role === 'user');
    const content = reply(last, Array.isArray(last?.content) ? last.content.find(block => block.type === 'tool_result') : undefined);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: `msg-${Date.now()}`, type: 'message', role: 'assistant', model: payload.model,
      content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: content.type === 'tool_use' ? { ...content, input: {} } : { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: content.type === 'tool_use'
      ? { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } : { type: 'text_delta', text: content.text } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: content.type === 'tool_use' ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {}); response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const session = new ClaudeSession({ sdk, env: { ...process.env, CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': ['fixture/anthropic'] }),
    CODA_MODEL_PROVIDERS: JSON.stringify({ 'fixture/anthropic': { plugin: 'fixture', title: 'Fixture', api: 'anthropic-messages',
      url: `http://127.0.0.1:${server.address().port}` } }) } });
  t.after(() => session.close());
  // Last: Claude Code writes under it until its session is closed, and a hook that throws keeps those after it from running.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  session.client = { notify: async () => {}, request: async (method, params) => card(method, params) };
  await session.open({ cwd, mcpServers: [] });
  session.launch.settings.permissions = permissions;
  await session.configure('model', 'fixture/anthropic/fake/permissions');
  return { session, cwd };
}

test('native questions accept or cancel through Coda, and a denied command stays denied', { timeout: 120_000 }, async t => {
  const results = [], cards = [];
  let scenario;
  const { session } = await nativeSession(t, { permissions: { ask: ['Bash'] }, reply: (last, result) => {
    if (result) results.push({ scenario, ...result });
    const command = scenario === 'command';
    const tool = { type: 'tool_use', id: `tool-${scenario}`, name: command ? 'Bash' : 'AskUserQuestion', input: command
      ? { command: 'printf coda-native-permissions', description: 'Print a test marker' }
      : { questions: [{ question: 'Continue?', header: 'Choice', multiSelect: false,
        options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }] }] } };
    return result || !JSON.stringify(last?.content).includes(`Run ${scenario}`) ? { type: 'text', text: 'done' } : tool;
  }, card: (method, params) => {
    cards.push({ scenario, method, params });
    return method === 'elicitation/create' ? scenario === 'accept'
      ? { action: 'accept', content: { q0: 'Yes' } } : { action: 'cancel' }
      : { outcome: { outcome: 'selected', optionId: 'deny' } };
  } });
  assert.equal(session.current.mode, 'default');
  for (scenario of ['accept', 'cancel', 'command']) {
    // The real SDK's turn says what it used, as this turn's own (the service's one model is no breakdown).
    const { usage, ...ended } = await session.prompt({ prompt: [{ type: 'text', text: `Run ${scenario}` }] });
    assert.deepEqual(ended, { stopReason: 'end_turn' });
    assert.ok(usage.totalTokens > 0 && usage.breakdown === undefined, JSON.stringify(usage));
    const card = cards.find(card => card.scenario === scenario);
    assert.equal(card?.method, scenario === 'command' ? 'session/request_permission' : 'elicitation/create', JSON.stringify(results));
    const result = results.find(result => result.scenario === scenario);
    assert.ok(result, `${scenario}: the native CLI must return the tool outcome to the model`);
    if (scenario === 'accept') assert.match(JSON.stringify(result.content), /Yes/);
    else assert.equal(result.is_error, true, JSON.stringify(result));
  }
});

// The fields that tell Claude Code's safety check from the user's own rules (`decisionReasonType`) are not in the SDK's types
// of the callback: an SDK that changes them asks the user here.
test('with every approval skipped, the native check on rm goes back to Claude, its rewrite runs, and the user\'s own ask rule still asks', { timeout: 120_000 }, async t => {
  const results = new Map(), cards = [];
  let commands = [];
  const { session, cwd } = await nativeSession(t, { permissions: { ask: ['Bash(ls:*)'] }, reply: (last, result) => {
    if (result) results.set(result.tool_use_id, result);
    if (!result && !JSON.stringify(last?.content).includes('Run commands')) return { type: 'text', text: 'done' };
    const next = commands.shift();
    return next ? { type: 'tool_use', id: next[0], name: 'Bash', input: { command: next[1], description: 'Test command' } } : { type: 'text', text: 'done' };
  }, card: (method, params) => {
    cards.push({ method, id: params.toolCall?.toolCallId });
    return { outcome: { outcome: 'selected', optionId: 'deny' } };
  } });
  const trash = join(cwd, 'trash');
  await mkdir(trash); await writeFile(join(trash, 'old.log'), '');
  await session.configure('mode', 'bypassPermissions');
  // By relative paths in the session's own directory, S a constant there or the command over: were the check to let one
  // through, it would remove nothing else.
  const steps = 'test -d trash && S=trash || exit 1\necho start; echo none | grep "$S"';
  commands = [['alone', 'rm -rf $(echo trash/none)'], ['steps', `${steps}; rm -rf $S/*.log`],
    ['rewritten', `${steps}; rm -rf "\${S:?}"/*.log`], ['rule', 'ls trash']];
  await session.prompt({ prompt: [{ type: 'text', text: 'Run commands' }] });
  for (const id of ['alone', 'steps']) {
    assert.equal(results.get(id)?.is_error, true, id);
    assert.match(JSON.stringify(results.get(id).content), /Dangerous rm operation/, id);
  }
  assert.notEqual(results.get('rewritten')?.is_error, true, JSON.stringify(results.get('rewritten')));
  assert.deepEqual(await readdir(trash), []);
  assert.deepEqual(cards, [{ method: 'session/request_permission', id: 'rule' }]);
});

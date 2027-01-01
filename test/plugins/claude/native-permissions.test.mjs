// The locked SDK/CLI against a local model: native permission and question control requests must still reach Coda.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { randomFillSync } from 'node:crypto';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { resolveFrom } from '../plugin.mjs';

const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);

// A session of the locked SDK/CLI, its model a local one: `reply(payload, result)` is the content block it answers a request
// with, `result` the tool result the request brings, `payload` the whole request; `card(method, params)` is Coda's answer to
// what it is asked.
async function nativeSession(t, { reply, card, permissions }) {
  const root = await mkdtemp(join(tmpdir(), 'coda claude native permissions '));
  const config = join(root, 'config'), cwd = join(root, 'work');
  await mkdir(config); await mkdir(cwd);
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (request.url.startsWith('/models')) return response.end(JSON.stringify({ data: [{ id: 'fake/permissions' }] }));
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(raw), last = payload.messages.findLast(message => message.role === 'user');
    const content = reply(last, Array.isArray(last?.content) ? last.content.find(block => block.type === 'tool_result') : undefined, payload);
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

// The note of a question and the pictures sent beside its answer, by the locked CLI: both in the request that brings the
// answer, and the turn's result names the message, so the prompt ends with that turn.
// A PNG of noise, which stays about the size of its pixels: in base64.
function noise(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0); body.copy(framed, 4); framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rows = randomFillSync(Buffer.alloc((width * 3 + 1) * height));
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

// A picture over a megabyte takes the CLI long enough to process that an answer written ahead of it would go without it.
for (const [size, picture] of [
  ['a small', () => 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='],
  ['a large', () => noise(700, 700)],
]) test(`native: text and ${size} picture added to an answer reach the model in the one request that brings the answer`, { timeout: 120_000 }, async t => {
  const data = picture();
  const requests = [], updates = [];
  let asked = false;
  const { session } = await nativeSession(t, { permissions: {}, reply: (last, result, payload) => {
    requests.push(payload);
    if (asked || !JSON.stringify(last?.content).includes('Ask me')) return { type: 'text', text: 'done' };
    asked = true;
    return { type: 'tool_use', id: 'tool-ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Continue?', header: 'Choice',
      multiSelect: false, options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }] }] } };
  }, card: () => ({ action: 'accept', content: { q0: 'Yes' }, _meta: { coda: { supplement: [
    { type: 'text', text: 'supplement-note-marker' }, { type: 'image', mimeType: 'image/png', data }] } } }) });
  session.client.notify = async (method, params) => { updates.push({ method, params }); };
  const { stopReason } = await session.prompt({ prompt: [{ type: 'text', text: 'Ask me' }] });
  assert.equal(stopReason, 'end_turn');
  const turn = requests.filter(payload => JSON.stringify(payload.messages).includes('Ask me'));
  assert.equal(turn.length, 2, 'the question, then one request with everything');
  const blocks = turn[1].messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
  const results = blocks.filter(block => block.type === 'tool_result');
  assert.match(JSON.stringify(results), /supplement-note-marker/);
  const sent = blocks.find(block => block.type === 'image')?.source.data;
  assert.ok(sent, 'the picture is in the same request');
  // The CLI sends a large one re-encoded.
  if (data.length < 1000) assert.equal(sent, data);
  assert.equal(session.steering.size, 0, 'the result named the message');
  assert.equal(updates.some(({ params }) => params.update?.sessionUpdate === 'user_message_chunk'), false);
  assert.equal(updates.some(({ method }) => method === '_coda/wait'), false, 'no turn of Claude\'s own');
});

// Asked in a turn the CLI begins on its own, as a background command ends: its result names the message of the pictures too,
// so nothing is left to take and the next prompt is answered by its own turn.
test('native: pictures added in a turn of Claude\'s own are taken by it, and the next prompt is not held', { timeout: 120_000 }, async t => {
  const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  let started = false, asked = false, answered = false;
  const carried = [], waits = [];
  const { session } = await nativeSession(t, { permissions: {}, reply: (last, result, payload) => {
    const said = JSON.stringify(last?.content);
    if (!started && said.includes('Start it')) {
      started = true;
      return { type: 'tool_use', id: 'tool-bg', name: 'Bash', input: { command: 'sleep 2', description: 'Wait', run_in_background: true } };
    }
    // The request the CLI makes on its own: it tells of the command that ended.
    if (!asked && said.includes('<task-notification>')) {
      asked = true;
      return { type: 'tool_use', id: 'tool-ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Continue?', header: 'Choice',
        multiSelect: false, options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }] }] } };
    }
    if (JSON.stringify(payload.messages).includes(PIXEL)) carried.push(payload);
    return { type: 'text', text: 'done' };
  }, card: method => {
    if (method !== 'elicitation/create') return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
    answered = true;
    return { action: 'accept', content: { q0: 'Yes' }, _meta: { coda: { supplement: [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: PIXEL }] } } };
  } });
  session.client.notify = async (method, params) => { if (method === '_coda/wait') waits.push(params); };
  assert.equal((await session.prompt({ prompt: [{ type: 'text', text: 'Start it' }] })).stopReason, 'end_turn');
  for (let i = 0; i < 1500 && !(answered && carried.length && !session.turning); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(answered, 'the turn of its own asked');
  assert.ok(carried.length, 'the pictures reached the model');
  for (let i = 0; i < 500 && session.steering.size; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(session.steering.size, 0, 'its result named the message');
  assert.ok(waits.length, 'told as a turn of its own');
  assert.equal((await session.prompt({ prompt: [{ type: 'text', text: 'Again' }] })).stopReason, 'end_turn');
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

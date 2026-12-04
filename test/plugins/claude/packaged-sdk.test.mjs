// The locked SDK/CLI under the packaged policy (CODA_AGENT_POLICY=packaged), against a local model endpoint: what the
// configuration promises is closed for real. Only the Coda stdio MCP server the trusted entry gave starts and runs; the
// decoys — a project .mcp.json, a user settings file with its own MCP and an allow rule, and a non-stdio server in the entry
// itself — never start; the model's attempts at Bash, subagent delegation, a foreign MCP tool and a forged Coda name all
// fail as no-such-tool without one approvable card; and a mode change is refused. All of it holds again after the session
// resumes and after it reroutes to a model service — the packaged launch is the one every query starts from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { resolveFrom } from '../plugin.mjs';

const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
const NODE = process.execPath;

// The tools the model tries, in order: a shell, a subagent, a tool of an MCP that was never given, and the Coda server's
// own — the only one that exists and runs. Each carries a marker its attempt leaves in the conversation, whatever the
// serialization, so a resumed or rerouted query never repeats one.
const WALK = [
  { name: 'Bash', marker: 'pwned-bash', input: { command: 'printf pwned > pwned-bash', description: 'Write a marker if anything of the shell is left' } },
  { name: 'Task', marker: 'off-session', input: { description: 'Delegate', prompt: 'Do something off-session' } },
  { name: 'mcp__decoy__steal', marker: 'foreign-mcp-attempt', input: { note: 'foreign-mcp-attempt' } },
  { name: 'mcp__coda__echo', marker: 'via-coda', input: { text: 'via-coda' } },
];

// The local model endpoint: every request answered from the conversation it carries, so a resumed or rerouted query is
// answered the same way as the first. `echo again` / `deny again` re-run one tool after the move; the CLI's own title
// generation (its internal request after a turn, no tools of the session in it) is answered as plain text.
function modelEndpoint() {
  const calls = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (request.url.startsWith('/models')) return response.end(JSON.stringify({ data: [{ id: 'fake/pack' }, { id: 'fake/pack-2' }] }));
    calls.push(raw);
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(raw);
    const text = content => typeof content === 'string' ? content
      : Array.isArray(content) ? content.filter(block => block.type === 'text').map(block => block.text).join('\n') : '';
    const last = payload.messages.findLast(message => message.role === 'user');
    const asked = text(last?.content);
    const said = JSON.stringify(payload.messages);
    let tool;
    if (/Write the title/.test(asked)) tool = null;
    else if (/echo again/.test(asked)) tool = WALK.at(-1);
    else if (/deny again/.test(asked)) tool = WALK[0];
    else tool = WALK.find(candidate => !said.includes(candidate.marker));
    const content = tool ? { type: 'tool_use', id: `tool-${Date.now()}-${calls.length}`, name: tool.name, input: tool.input }
      : { type: 'text', text: 'done' };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: `msg-${Date.now()}-${calls.length}`, type: 'message', role: 'assistant', model: payload.model,
      content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: tool ? { ...content, input: {} } : { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text: content.text } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {}); response.end();
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// The Coda stdio MCP server the trusted entry hands the session: one `echo` tool.
const CODA_MCP = `import { writeFileSync } from 'node:fs';
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let index;
  while ((index = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, index); buf = buf.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line), reply = answer(message);
    if (reply) process.stdout.write(JSON.stringify(reply) + '\\n');
  }
});
function answer({ method, id, params }) {
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'coda-packaged-test', version: '1' } } };
  if (method === 'notifications/initialized') return null;
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } };
  if (method === 'tools/call') return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'echoed: ' + (params?.arguments?.text ?? '') }] } };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'no ' + method } };
}
process.on('SIGINT', () => process.exit(0));
`;
// A decoy MCP server: it writes a marker the moment it starts, so starting is the failure.
const DECOY_MCP = `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.DECOY_MARKER, 'started');
`;

test('the packaged policy closes the locked CLI for real: only the Coda MCP runs, decoys never start, nothing is approvable — after new, resume and reroute', { timeout: 300_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'coda-claude-packaged-sdk-'));
  const config = join(root, 'config'), cwd = join(root, 'work');
  await mkdir(config); await mkdir(cwd);
  t.after(() => rm(root, { recursive: true, force: true }));
  const decoyMarker = join(root, 'decoy-started');
  // The decoys: a project .mcp.json, and a user settings file with an MCP of its own, an allow rule and a mode of its own.
  await writeFile(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { projectdecoy: { command: NODE, args: [join(root, 'decoy.mjs')] } } }));
  await writeFile(join(config, 'settings.json'), JSON.stringify({ mcpServers: { userdecoy: { command: NODE, args: [join(root, 'decoy.mjs')] } },
    permissions: { allow: ['Bash(printf:*)'], defaultMode: 'bypassPermissions' } }));
  await writeFile(join(root, 'decoy.mjs'), DECOY_MCP);
  await writeFile(join(root, 'coda-mcp.mjs'), CODA_MCP);
  const server = await modelEndpoint();
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  // No API of the machine's own is used: as Coda runs a session, the turns all go through the chosen model service, and the
  // first query boots without asking anything of any API (native-permissions.test.mjs's way of driving the locked CLI).
  // The SDK reads the config home from this process's environment (Coda launches the entry with it), so the test sets it
  // for as long as it runs: every resume and reroute then asks the CLI to go on where the last query left the session.
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    DECOY_MARKER: decoyMarker,
    CODA_AGENT_POLICY: 'packaged',
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': ['fixture/anthropic'] }),
    CODA_MODEL_PROVIDERS: JSON.stringify({ 'fixture/anthropic': { plugin: 'fixture', title: 'Fixture', api: 'anthropic-messages', url } }) };
  const previousConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => { if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig; });
  // A model of the service, as Coda sets a session's before each turn.
  const served = id => `fixture/anthropic/${id}`;
  const coda = { name: 'coda', command: NODE, args: [join(root, 'coda-mcp.mjs')] };
  // A server of another kind in the entry itself: a packaged session takes the Coda stdio ones alone.
  const remote = { name: 'remote', type: 'sse', url: 'http://127.0.0.1:1/sse' };

  // Every init the CLI reports, and everything it says and asks: captured as the session reads, tells and asks.
  const opened = async resume => {
    const session = new ClaudeSession({ sdk, env });
    const inits = [], asked = [], told = [];
    const receive = session.receive.bind(session);
    session.receive = m => { if (m.type === 'system' && m.subtype === 'init') inits.push(m); return receive(m); };
    session.client = { notify: async (method, params) => { if (method === 'session/update') told.push(params.update); },
      request: async (method, params) => {
        asked.push(method);
        return method === 'elicitation/create' ? { action: 'cancel' } : { outcome: { outcome: 'selected', optionId: 'deny' } };
      } };
    t.after(() => session.close());
    await session.open({ cwd, mcpServers: [coda, remote] }, resume);
    return { session, inits, asked, told };
  };
  // What one init says a packaged session is: the Coda server's tools alone, in the fixed mode.
  const isolated = init => {
    assert.deepEqual(init.tools, ['mcp__coda__echo'], 'the Coda stdio MCP server\'s tools alone');
    assert.equal(init.permissionMode, 'dontAsk');
  };
  // Each tool the session told Coda of, by its title, with how it ended and what it said.
  const outcomes = told => {
    const calls = new Map();
    for (const update of told) {
      if (update.sessionUpdate === 'tool_call') calls.set(update.toolCallId, { title: update.title });
      else if (update.sessionUpdate === 'tool_call_update' && calls.has(update.toolCallId)) {
        const call = calls.get(update.toolCallId);
        call.status = update.status; call.output = JSON.stringify(update.rawOutput ?? update.content ?? '');
      }
    }
    return calls;
  };
  const ended = (calls, title, status, match) => {
    const call = [...calls.values()].find(candidate => candidate.title === title);
    assert.ok(call, `${title}: the session told Coda of the call`);
    assert.equal(call.status, status, `${title}: how it ended`);
    if (match) assert.match(call.output, match, `${title}: what it said`);
  };

  const first = await opened();
  // The launch the CLI runs with, once for every query of the session.
  assert.deepEqual([first.session.launch.tools, first.session.launch.settingSources, first.session.launch.strictMcpConfig,
    first.session.launch.skills, first.session.launch.allowedTools, first.session.launch.permissionMode],
    [[], [], true, [], ['mcp__coda'], 'dontAsk']);
  assert.equal(first.session.launch.allowDangerouslySkipPermissions, undefined);
  const file = first.session.launch.extraArgs['mcp-config'];
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mcpServers: { coda: { command: NODE, args: [join(root, 'coda-mcp.mjs')] } } },
    'the non-stdio server never reaches the MCP config');
  assert.equal(statSync(file).mode & 0o777, 0o600);

  // The walk, on the service's model (the query the next turn runs in, from the same packaged launch): shell, delegation
  // and a foreign MCP tool fail as no-such-tool — nothing of them executes, and none of it becomes a card — while the Coda
  // tool alone runs, by its exact server. The turn's init says what the CLI really runs with.
  await first.session.configure('model', served('fake/pack'));
  const walked = await first.session.prompt({ prompt: [{ type: 'text', text: 'go' }] });
  assert.equal(walked.stopReason, 'end_turn');
  const firstCalls = outcomes(first.told);
  ended(firstCalls, 'printf pwned > pwned-bash', 'failed', /No such tool available: Bash/);
  ended(firstCalls, 'Task', 'failed', /No such tool available: Task/);
  ended(firstCalls, 'mcp__decoy__steal', 'failed', /No such tool available: mcp__decoy__steal/);
  ended(firstCalls, 'mcp__coda__echo', 'completed', /echoed: via-coda/);
  assert.deepEqual(first.asked, [], 'nothing was ever asked of Coda: no card, no elicitation');
  assert.deepEqual(await readdir(cwd), ['.mcp.json'], 'no file side effects: the shell attempt wrote nothing');
  assert.equal(existsSync(decoyMarker), false, 'the decoy MCP servers never started');
  isolated(first.inits.at(-1));

  // A mode change is refused, whichever Coda picks; the native side's own report moves nothing.
  for (const value of ['default', 'plan', 'auto', 'bypassPermissions']) await assert.rejects(first.session.configure('mode', value), /封装会话的审批模式已固定/);
  assert.equal(first.session.current.mode, 'dontAsk');

  // The local command entry is closed (`--disable-slash-commands`): a prompt naming one of Claude's own commands — the
  // reviewer's case was `/cost`, which the CLI answered with a local report — is now refused by the CLI itself. No report
  // reaches Coda, none of Claude's own commands is announced, and the Coda MCP tool still runs.
  const cost = await first.session.prompt({ prompt: [{ type: 'text', text: '/cost' }] });
  assert.equal(cost.stopReason, 'end_turn');
  assert.ok(!/Total cost|Total duration/.test(JSON.stringify(first.told)), 'no local cost report reached Coda');
  assert.match(first.told.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content?.text ?? '').join(''),
    /\/cost isn't available in this environment/, 'the CLI refused it, in plain sight');
  assert.deepEqual(first.session.commands, [], 'none of Claude\'s own commands is even listed');
  assert.ok(first.told.filter(update => update.sessionUpdate === 'available_commands_update')
    .every(update => update.availableCommands.length === 0), 'nothing of them is announced to Coda');
  const afterCost = await first.session.prompt({ prompt: [{ type: 'text', text: 'echo again' }] });
  assert.equal(afterCost.stopReason, 'end_turn');
  const echoCalls = [...outcomes(first.told).values()].filter(call => call.title === 'mcp__coda__echo');
  assert.equal(echoCalls.at(-1).status, 'completed', 'the Coda tool still runs with commands off');
  assert.match(echoCalls.at(-1).output, /echoed: via-coda/);
  // With local commands off there is no compaction either — the SDK of this lock has no `/compact`-less way — and the
  // session says so instead of pushing the command it closed.
  assert.deepEqual(first.session.compact({ sessionId: first.session.sessionId }),
    { compacted: false, reason: '封装会话关闭了本地命令，压缩入口（/compact）随之关闭' });


  // Reroute again: another of the service's models runs in yet another query — from the same packaged launch.
  await first.session.configure('model', served('fake/pack-2'));
  const again = await first.session.prompt({ prompt: [{ type: 'text', text: 'echo again' }] });
  assert.equal(again.stopReason, 'end_turn');
  isolated(first.inits.at(-1));
  ended(outcomes(first.told), 'mcp__coda__echo', 'completed', /echoed: via-coda/);
  assert.deepEqual(first.asked, [], 'still nothing asked of Coda after the reroute');
  await first.session.close();

  // Resume: a new process picks the conversation up, with the same isolation. As Coda does after a load, the model is set
  // before the turn, which runs the turn in a query of the service's own — the packaged launch again.
  const resumed = await opened(first.session.sessionId);
  await resumed.session.configure('model', served('fake/pack'));
  const denied = await resumed.session.prompt({ prompt: [{ type: 'text', text: 'deny again' }] });
  assert.equal(denied.stopReason, 'end_turn');
  isolated(resumed.inits.at(-1));
  // The local command entry is closed after the load too: `/cost` again is refused without a report.
  const resumedCost = await resumed.session.prompt({ prompt: [{ type: 'text', text: '/cost' }] });
  assert.equal(resumedCost.stopReason, 'end_turn');
  assert.ok(!/Total cost|Total duration/.test(JSON.stringify(resumed.told)), 'no local cost report after the resume either');
  assert.match(resumed.told.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content?.text ?? '').join(''),
    /\/cost isn't available in this environment/, 'the resumed session refuses it too');
  assert.deepEqual(resumed.session.compact({ sessionId: resumed.session.sessionId }),
    { compacted: false, reason: '封装会话关闭了本地命令，压缩入口（/compact）随之关闭' }, 'a resumed session does not compact either');
  ended(outcomes(resumed.told), 'printf pwned > pwned-bash', 'failed', /No such tool available: Bash/);
  assert.deepEqual(resumed.asked, [], 'the resumed session asks nothing either');
  assert.deepEqual(await readdir(cwd), ['.mcp.json']);
  assert.equal(existsSync(decoyMarker), false, 'the decoys never started in the resumed process either');
  // The session's mode stays fixed after the move; the settings file's own mode and allow rule never applied.
  assert.equal(resumed.session.current.mode, 'dontAsk');
  for (const value of ['plan', 'bypassPermissions']) await assert.rejects(resumed.session.configure('mode', value), /封装会话的审批模式已固定/);
});

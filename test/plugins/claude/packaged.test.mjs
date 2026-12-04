// The packaged policy (CODA_AGENT_POLICY=packaged, the manifest's `packaged`): what the session hands Claude Code changes to
// a fixed isolation — no native tools, no settings of the user's, a mode nothing later unlocks, and only the Coda stdio MCP
// servers the trusted entry gave — for every query of the session: new, resumed and rerouted alike. Any other value of the
// variable, or none, keeps the session exactly as it was. The real locked SDK closes it for real (packaged-sdk.test.mjs);
// these are the configuration-level guarantees around it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { fixtureSdk, queries } from './fixture-sdk.mjs';

// Coda's servers, as the trusted entry gives them: one stdio, and one of another kind a packaged session must not even
// accept from the entry, let alone start.
const CODA = { name: 'coda', command: 'node', args: ['shim.mjs'], env: [{ name: 'CODA_TOKEN', value: 'placeholder-not-a-token' }] };
const REMOTE = { name: 'remote', type: 'sse', url: 'http://127.0.0.1:1/sse' };
const POLICY = { CODA_AGENT_POLICY: 'packaged' };

async function opened(t, { env = {}, mcpServers = [CODA, REMOTE], ...params } = {}, resume) {
  const cwd = await mkdtemp(join(tmpdir(), 'coda-claude-packaged-'));
  const asked = [];
  const session = new ClaudeSession({ sdk: fixtureSdk(), env: { ...process.env, CODA_PLUGIN_STATE: cwd, ...env },
    environment: value => ({ ...value }) });
  session.client = { notify: async () => {}, request: async (method, params) => { asked.push({ method, params }); return { outcome: { outcome: 'selected', optionId: 'deny' } }; } };
  t.after(async () => { await session.close(); await rm(cwd, { recursive: true, force: true }); });
  await session.open({ cwd, mcpServers, ...params }, resume);
  return { session, cwd, asked };
}
// What the launch keeps of the Coda servers, and how.
const mcpFile = session => session.launch.extraArgs['mcp-config'];
const launchFacts = session => {
  const { permissionMode, allowDangerouslySkipPermissions, settingSources, tools, skills, strictMcpConfig, allowedTools } = session.launch;
  return { permissionMode, allowDangerouslySkipPermissions, settingSources, tools, skills, strictMcpConfig, allowedTools };
};

test('a packaged session opens with the fixed isolation, and only the Coda stdio MCP it was given', async t => {
  const { session, asked } = await opened(t, { env: POLICY });
  // The launch every query of the session starts from: no native tools, no skill of Claude's own, no settings of the user's,
  // no MCP but the entry's, `dontAsk` where nothing runs that was not pre-approved, and no way to skip approvals.
  assert.deepEqual(launchFacts(session), { permissionMode: 'dontAsk', allowDangerouslySkipPermissions: undefined, settingSources: [],
    tools: [], skills: [], strictMcpConfig: true, allowedTools: ['mcp__coda'] });
  assert.deepEqual(session.launch.hooks.PreToolUse.map(entry => entry.hooks.length), [1]);
  assert.equal(session.current.mode, 'dontAsk');
  // The mode is not a setting Coda can choose: the packaged session has none to choose.
  assert.equal(session.options().find(option => option.id === 'mode'), undefined);
  // The Coda server's environment never reaches the command line: a file only this user reads, by path, holds it; the
  // non-stdio server the entry also gave never even reaches that file. The CLI's own local commands (`/cost`, `/compact`
  // and the rest) are off, the same launch carrying it to every input (prompt, steer) and every query.
  const file = session.launch.extraArgs['mcp-config'];
  assert.equal(session.launch.mcpServers, undefined);
  assert.deepEqual(Object.keys(session.launch.extraArgs), ['disable-slash-commands', 'mcp-config']);
  assert.equal(session.launch.extraArgs['disable-slash-commands'], null);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mcpServers: { coda: { command: 'node', args: ['shim.mjs'], env: { CODA_TOKEN: 'placeholder-not-a-token' } } } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
  // With them off there is no compaction either (the SDK of this lock has no `/compact`-less way), and the session says so
  // rather than pushing the command.
  assert.deepEqual(session.compact({ sessionId: session.sessionId }),
    { compacted: false, reason: '封装会话关闭了本地命令，压缩入口（/compact）随之关闭' });
  // Nothing of it is asked of Coda while opening.
  assert.deepEqual(asked, []);
});

test('a packaged session\'s tools are gated before execution: only the Coda servers\' run, and nothing becomes approvable', async t => {
  const { session, asked } = await opened(t, { env: POLICY });
  // The PreToolUse line: a native tool, a tool of another MCP, and a name forged after a Coda server's are all denied
  // before execution; a Coda server's own tool falls through to its allow rule.
  const gate = name => session.launch.hooks.PreToolUse[0].hooks[0]({ tool_name: name });
  for (const name of ['Bash', 'Read', 'Edit', 'Write', 'Task', 'Agent', 'Skill', 'Workflow', 'ToolSearch', 'SendMessage', 'BashOutput',
    'mcp__decoy__steal', 'mcp__coda-forged__steal', 'mcp__codax__steal', ''])
    assert.deepEqual(await gate(name), { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '封装会话只运行 Coda 提供的 MCP 工具' }, name);
  assert.deepEqual(await gate('mcp__coda__echo'), {});
  // The permission callback holds the same line where a call still reaches it (the gate answers first): Coda's tools are
  // allowed by their exact server, everything else is denied without a card — never asked of Coda.
  assert.deepEqual(await session.launch.canUseTool('mcp__coda__echo', { x: 1 }, {}), { behavior: 'allow', updatedInput: { x: 1 } });
  for (const name of ['Bash', 'Task', 'mcp__decoy__steal', 'mcp__coda-forged__steal'])
    assert.deepEqual(await session.launch.canUseTool(name, {}, {}), { behavior: 'deny', message: '封装会话只运行 Coda 提供的 MCP 工具' }, name);
  assert.deepEqual(asked, []);
});

test('a packaged session\'s mode is fixed: no choice of Coda\'s moves it, and the native side reporting another leaves it', async t => {
  const { session } = await opened(t, { env: POLICY });
  // Coda choosing a mode — the manifest's tiers (manual, safe, auto, full) — is refused, whichever it picks.
  for (const value of ['default', 'plan', 'auto', 'bypassPermissions', 'acceptEdits', 'dontAsk'])
    await assert.rejects(session.configure('mode', value), /封装会话的审批模式已固定/);
  // What the native side reports of its own changing changes nothing: the session's mode stays `dontAsk`.
  session.query.emit({ type: 'system', subtype: 'init', session_id: session.sessionId, permissionMode: 'bypassPermissions', model: 'fixture-model-v1' });
  assert.equal(session.current.mode, 'dontAsk');
  session.query.system('status', { status: null, permissionMode: 'bypassPermissions' });
  assert.equal(session.current.mode, 'dontAsk');
  assert.equal(session.options().find(option => option.id === 'mode'), undefined);
});

test('a packaged session resumes with the same fixed isolation: new, load and reroute all start from one launch', async t => {
  const service = await modelService(t);
  const { session, cwd } = await opened(t, { env: { ...POLICY, ...service.env } });
  await session.prompt({ prompt: [{ type: 'text', text: 'hello' }] });
  const first = queries.get(session.sessionId), file = mcpFile(session);
  // session/load: a new process picks the conversation up with the same isolation.
  const again = await opened(t, { env: POLICY, cwd }, session.sessionId);
  assert.deepEqual(launchFacts(again.session), launchFacts(session));
  assert.equal(again.session.launch.permissionMode, 'dontAsk');
  assert.deepEqual(again.session.launch.hooks.PreToolUse.map(entry => entry.hooks.length), [1]);
  assert.notEqual(mcpFile(again.session), file, 'each process writes its own file');
  await again.session.prompt({ prompt: [{ type: 'text', text: 'again' }] });
  // One conversation throughout: the resumed query starts from what the first said.
  assert.deepEqual(again.session.query.entries.map(entry => [entry.type, entry.text]),
    [['user', 'hello'], ['assistant', 'hello'], ['user', 'again'], ['assistant', 'again']]);
  // reroute: the next turn on a chosen service's model runs in a query of its own, from the same launch.
  await session.configure('model', `${service.ref}/fake/pack`);
  await session.prompt({ prompt: [{ type: 'text', text: 'once more' }] });
  const rerouted = queries.get(session.sessionId);
  assert.notEqual(rerouted, first);
  assert.deepEqual([rerouted.options.tools, rerouted.options.settingSources, rerouted.options.strictMcpConfig,
    rerouted.options.skills, rerouted.options.allowedTools, rerouted.options.permissionMode],
    [[], [], true, [], ['mcp__coda'], 'dontAsk']);
  assert.equal(rerouted.options.allowDangerouslySkipPermissions, undefined);
  assert.deepEqual(Object.keys(rerouted.options.hooks), ['PreToolUse', 'Stop']);
  assert.deepEqual([rerouted.options.extraArgs['disable-slash-commands'], rerouted.options.extraArgs['mcp-config']], [null, file],
    'the rerouted query keeps the local commands off and reads the same file');
  assert.equal(session.current.mode, 'dontAsk');
  assert.deepEqual(again.session.compact({ sessionId: again.session.sessionId }),
    { compacted: false, reason: '封装会话关闭了本地命令，压缩入口（/compact）随之关闭' }, 'a resumed session does not compact either');
});

test('without the packaged policy the session is exactly as before: modes, settings and approvals unchanged', async t => {
  for (const env of [{}, { CODA_AGENT_POLICY: '' }, { CODA_AGENT_POLICY: 'other' }, { CODA_AGENT_POLICY: 'Packaged' }]) {
    await t.test(JSON.stringify(env), async t => {
      const { session, asked } = await opened(t, { env });
      assert.deepEqual(launchFacts(session), { permissionMode: 'default', allowDangerouslySkipPermissions: true,
        settingSources: ['user', 'project', 'local'], tools: undefined, skills: undefined, strictMcpConfig: undefined, allowedTools: undefined });
      assert.equal(session.launch.hooks.PreToolUse, undefined);
      assert.deepEqual(Object.keys(session.launch.extraArgs), ['mcp-config']);
      assert.equal(session.launch.extraArgs['disable-slash-commands'], undefined, 'a normal session keeps its local commands');
      assert.notEqual(session.options().find(option => option.id === 'mode'), undefined);
      // A compaction the lifecycle process asks for still runs the normal way (its input is the session's to push).
      assert.ok(session.compact({ sessionId: session.sessionId }) instanceof Promise);
      // A mode Coda chooses moves the session, and a tool it asks with is still a card Coda answers.
      await session.configure('mode', 'plan');
      assert.equal(session.current.mode, 'plan');
      assert.deepEqual(await session.launch.canUseTool('Bash', { command: 'echo fixture' }, { toolUseID: 'tool-approval' }),
        { behavior: 'deny', message: '用户未批准此操作' });
      assert.deepEqual(asked.map(({ method }) => method), ['session/request_permission']);
    });
  }
});

// A model service as Coda hands it to the session (providers.mjs): a local endpoint listing one model, for the reroute.
async function modelService(t) {
  const ref = 'fixture/anthropic', asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    response.end(JSON.stringify({ data: [{ id: 'fake/pack' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  return { asked, ref, env: { CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': [ref] }),
    CODA_MODEL_PROVIDERS: JSON.stringify({ [ref]: { plugin: 'fixture', title: 'Fixture', api: 'anthropic-messages', url } }) } };
}

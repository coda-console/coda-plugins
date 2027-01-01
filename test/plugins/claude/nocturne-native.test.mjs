// A borrowed Claude session in Nocturne with Claude Code's own tools (README「Nocturne 出借」): the mount told as the connection
// opens, what Claude Code is started with, the project machine as the only one to ask, and the shell prefix run by real shells.
// Every command here only prints or exits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agentCapabilitiesProblem } from '@coda-console/protocol/agent';
import { claudeDescriptor } from '../../../plugins/claude/agent/layer.mjs';
import { nocturne } from '../../../plugins/claude/agent/lend.mjs';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { fixtureSdk, queries } from './fixture-sdk.mjs';

const FILES = 'coda.workspace-files', ROOT = '/srv/repo';
const NATIVE = ['Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'Bash', 'TaskStop', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'ToolSearch'];
const server = { type: 'http', url: 'http://127.0.0.1:9/token' };

// `facts`: what the project machine says of itself; `unready`: what the layer answers; `answer`: what Coda answers a request.
async function setup(t, { isolation = 'nocturne', facts = { root: ROOT, loginShell: '/usr/bin/zsh' }, unready = { supported: true, identity: nocturne }, answer } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'claude-native-')));
  const out = [], handshakes = [], probes = [], cards = [], fixture = fixtureSdk();
  let inbox, next = 0;
  // The guest's cwd is no directory here: the fixture keeps its history beside the session instead.
  const sdk = { ...fixture, query: input => fixture.query({ ...input, options: { ...input.options, cwd: directory } }), getSessionInfo: async () => undefined };
  const session = new ClaudeSession({ sdk, isolation, env: { CODA_PLUGIN_STATE: directory, CODA_TOKEN: 'secret', CLAUDE_CODE_SHELL: '/wrong' }, environment: value => ({ ...value }),
    borrowed: { directory, server, isolated: { signal: new AbortController().signal },
      initializeProvider: async name => { handshakes.push(name); return { _meta: { coda: { projectEnvironment: facts } } }; },
      layer: { unready: async (signal, binding) => { probes.push(binding); return unready; }, spawn: () => assert.fail('the fixture starts no process') } } });
  session.connect({ readable: new ReadableStream({ start(controller) { inbox = controller; } }), writable: new WritableStream({ write(m) {
    out.push(m);
    if (m.method && m.id !== undefined) { cards.push(m); inbox.enqueue({ jsonrpc: '2.0', id: m.id, result: answer(m) }); }
  } }) });
  t.after(async () => { await session.close(); await rm(directory, { recursive: true, force: true }); });
  async function request(method, params) {
    const id = `coda-${++next}`;
    inbox.enqueue({ jsonrpc: '2.0', id, method, params });
    for (;;) {
      const said = out.find(m => m.id === id && !m.method);
      if (said) return said;
      await delay(2, undefined, { signal: t.signal });
    }
  }
  const c = { session, request, handshakes, probes, cards,
    initialize: async (providers = [FILES]) => (await request('initialize', { protocolVersion: 1, _meta: { coda: { providerMcpNames: providers } } })).result.agentCapabilities,
    open: async (coda = {}) => {
      const { result, error } = await request('session/new', { cwd: '/project', _meta: { coda: { friendMcpNames: ['workspace', 'coda'], ...coda } } });
      assert.equal(error, undefined);
      c.query = queries.get(result.sessionId); c.sessionId = result.sessionId;
      return result;
    },
    mode: value => request('session/set_config_option', { sessionId: c.sessionId, configId: 'mode', value }),
    ask: (tool, input = {}, context = {}) => c.query.options.canUseTool(tool, input, { signal: new AbortController().signal, toolUseID: 'call', ...context }) };
  return c;
}
const choose = optionId => () => ({ outcome: { outcome: 'selected', optionId } });

test('in Nocturne the connection says where the project is mounted; the session takes the same handshake', async t => {
  const c = await setup(t);
  const capabilities = await c.initialize();
  assert.deepEqual(capabilities._meta.coda.workspaceAccess, { mode: 'provider-mount', root: ROOT });
  assert.deepEqual(capabilities._meta.coda.compact, {});
  assert.equal(agentCapabilitiesProblem(capabilities), null);
  await c.open();
  assert.deepEqual(c.handshakes, [FILES]);
  // Asked again as the session opens, by its binding.
  assert.equal(c.probes.length, 2);
  assert.ok(c.query.options.systemPrompt.append.includes(ROOT));
});

test('nothing is told of a mount for the catalog, through the built-in MCP, or where Nocturne or the root will not do', async t => {
  for (const [options, providers, handshakes] of [
    [{}, [], 0], [{ isolation: 'app-sealed' }, [FILES], 0], [{ unready: { supported: false, message: '未就绪' } }, [FILES], 1],
    ...[undefined, '/', 'srv/repo', '/srv/../repo', '/srv/repo/', '/srv//repo', '/srv/re\npo'].map(root => [{ facts: { root } }, [FILES], 1]),
  ]) {
    const c = await setup(t, options), capabilities = await c.initialize(providers);
    assert.equal(capabilities._meta.coda.workspaceAccess, undefined, JSON.stringify(options));
    assert.equal(c.handshakes.length, handshakes, JSON.stringify(options));
  }
});

test('in Nocturne Claude has its own twelve tools and the services by name, without the controller, and stays sealed', async t => {
  const c = await setup(t);
  await c.initialize();
  await c.open();
  const { options } = c.query;
  assert.deepEqual(options.tools, NATIVE);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(options.extraArgs['mcp-config'], 'utf8')).mcpServers), ['coda']);
  assert.deepEqual(c.session.required, ['coda']);
  assert.deepEqual(options.allowedTools, ['Read', 'Glob', 'Grep', 'TaskStop', 'ToolSearch', 'mcp__coda__*']);
  assert.deepEqual(options.settingSources, []);
  // Its commands stay, for /compact alone (isolated-session.test.mjs); no tool of its runs a skill.
  assert.deepEqual([options.extraArgs['strict-mcp-config'], 'disable-slash-commands' in options.extraArgs], [null, false]);
  assert.equal(options.additionalDirectories, undefined);
  assert.equal(options.settings.autoMemoryEnabled, false);
  assert.deepEqual([options.env.CODA_TOKEN, options.env.CLAUDE_CODE_SHELL, options.env.ENABLE_CLAUDEAI_MCP_SERVERS, options.env.CLAUDE_CODE_HOST_PROMPT_SUPERSEDES_RECORD],
    [undefined, undefined, 'false', '1']);
  // The guest's own, whatever the project machine's login shell, which Claude is told.
  assert.equal(options.env.SHELL, '/bin/bash');
  assert.ok(options.systemPrompt.append.includes('/usr/bin/zsh'));
  // Claude Code's own notes speak of the machine it runs on, the guest's shell included.
  assert.ok(options.systemPrompt.append.includes('Claude Code 自己写的环境说明里，Platform、Shell 和 OS Version 说的是它自己运行的机器，不是执行命令的机器，写命令时以这里为准。'));
});

test('in Nocturne a session without a service by name needs none, and does not look for the controller\'s tools', async t => {
  const c = await setup(t);
  await c.initialize();
  await c.open({ friendMcpNames: undefined });
  assert.deepEqual(c.session.required, []);
  assert.deepEqual(JSON.parse(readFileSync(c.query.options.extraArgs['mcp-config'], 'utf8')).mcpServers, {});
});

test('through the built-in MCP nothing changes: the controller\'s tools alone, `dontAsk`', async t => {
  const c = await setup(t, { isolation: 'app-sealed' });
  await c.initialize();
  const { configOptions } = await c.open();
  const { options } = c.query;
  assert.deepEqual(options.tools, []);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(options.extraArgs['mcp-config'], 'utf8')).mcpServers), ['controller', 'coda']);
  assert.deepEqual([options.permissionMode, options.allowDangerouslySkipPermissions, options.env.SHELL], ['dontAsk', false, '/usr/bin/zsh']);
  assert.equal(options.hooks.PreToolUse, undefined);
  // The shell Claude Code names is the project machine's login shell here, so it is not called wrong.
  assert.ok(options.systemPrompt.append.includes('Claude Code 自己写的环境说明里，Platform 和 OS Version 说的是它自己运行的机器，不是执行命令的机器，写命令时以这里为准。'));
  assert.ok(!options.systemPrompt.append.includes('Shell 和'));
  assert.equal(configOptions[0].currentValue, 'dontAsk');
  assert.equal(configOptions[0].options.length, 6);
  assert.match((await c.mode('default')).error.message, /主控批准/);
  for (const tool of NATIVE) assert.equal((await c.ask(tool)).behavior, 'deny');
  assert.equal((await c.ask('mcp__controller__workspace__bash')).behavior, 'allow');
});

test('the four modes in Nocturne, each in Claude Code\'s own; the others are refused', async t => {
  const c = await setup(t);
  await c.initialize();
  const { configOptions } = await c.open();
  assert.equal(configOptions[0].currentValue, 'default');
  assert.deepEqual(configOptions[0].options.map(option => option.value), ['default', 'plan', 'dontAsk', 'bypassPermissions']);
  assert.deepEqual([c.query.options.permissionMode, c.query.options.allowDangerouslySkipPermissions], ['bypassPermissions', true]);
  for (const [mode, native] of [['plan', 'plan'], ['dontAsk', 'dontAsk'], ['bypassPermissions', 'bypassPermissions'], ['default', 'bypassPermissions']]) {
    assert.equal((await c.mode(mode)).result.configOptions[0].currentValue, mode);
    assert.equal(c.query.mode, native);
  }
  for (const mode of ['auto', 'acceptEdits']) assert.match((await c.mode(mode)).error.message, /审批模式不可用/);
  // Claude Code's own mode is not taken for the one chosen, but for a plan.
  c.query.system('status', { permissionMode: 'bypassPermissions' });
  await c.query.stop(undefined);
  assert.equal(c.session.current.mode, 'default');
  // One chosen once its Claude Code has exited is what the next starts in.
  c.query.close();
  while (c.session.phase !== 'sleeping') await delay(2, undefined, { signal: t.signal });
  await c.mode('plan');
  assert.equal((await c.request('session/prompt', { sessionId: c.sessionId, prompt: [{ type: 'text', text: 'next' }] })).result.stopReason, 'end_turn');
  const woken = queries.get(c.sessionId);
  assert.notEqual(woken, c.query);
  assert.deepEqual([woken.options.permissionMode, woken.mode], ['plan', 'plan']);
});

const held = { decisionReasonType: 'safetyCheck', decisionReason: 'synthetic reason' };
const rule = destination => ({ type: 'addRules', destination, behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'printf:*' }] });

test('by default the project machine asks: Claude\'s own tools go through without a card, others are refused', async t => {
  const c = await setup(t, { answer: choose('deny') });
  await c.initialize();
  await c.open();
  for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit']) assert.deepEqual(await c.ask(tool, { a: 1 }), { behavior: 'allow', updatedInput: { a: 1 } });
  assert.equal((await c.ask('mcp__coda__send')).behavior, 'allow');
  for (const tool of ['WebFetch', 'WebSearch', 'Agent', 'Skill', 'CronCreate', 'mcp__controller__workspace__bash', 'mcp__other__x']) assert.equal((await c.ask(tool)).behavior, 'deny', tool);
  assert.deepEqual(c.cards, []);
  // What the safety check holds goes back three times, then is asked here: the project machine may be skipping approvals.
  for (let i = 0; i < 3; i++) {
    const { behavior, message } = await c.ask('Bash', { command: 'synthetic' }, held);
    assert.equal(behavior, 'deny');
    assert.match(message, /synthetic reason/);
  }
  assert.deepEqual(c.cards, []);
  assert.equal((await c.ask('Bash', { command: 'synthetic' }, held)).behavior, 'deny');
  assert.deepEqual(c.cards.map(card => card.method), ['session/request_permission']);
  for (const mode of ['plan', 'dontAsk']) {
    await c.mode(mode);
    assert.equal((await c.ask('Bash', {}, held)).behavior, 'deny');
  }
  assert.equal(c.cards.length, 1);
});

test('in a plan or `dontAsk` no command starts and nothing is written but the plan, before Claude Code\'s own permissions', async t => {
  const c = await setup(t);
  await c.initialize();
  await c.open();
  const before = (tool_name, tool_input = {}, permission_mode) => c.query.options.hooks.PreToolUse[0].hooks[0]({ tool_name, tool_input, permission_mode });
  const denied = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '当前审批模式不允许这个操作' } };
  const plan = { file_path: '/workspace/view/home/.claude/plans/a.md' }, project = { file_path: ROOT + '/a' };
  for (const mode of ['default', 'bypassPermissions']) {
    await c.mode(mode);
    for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit']) assert.deepEqual(await before(tool, project, 'bypassPermissions'), {});
  }
  // A plan Claude Code has begun and not told yet.
  assert.deepEqual(await before('Bash', {}, 'plan'), denied);
  for (const mode of ['plan', 'dontAsk']) {
    await c.mode(mode);
    for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit']) assert.deepEqual(await before(tool, project), denied, `${mode} ${tool}`);
    assert.deepEqual(await before('Write', { file_path: '/workspace/view/home/.claude/plans/../settings.json' }), denied);
    for (const tool of ['Edit', 'Write']) assert.deepEqual(await before(tool, plan), mode === 'plan' ? {} : denied);
    for (const tool of ['Read', 'Glob', 'Grep', 'ExitPlanMode', 'AskUserQuestion', 'mcp__coda__send']) assert.deepEqual(await before(tool, project), {});
  }
});

test('with approvals skipped, only what the safety check still holds is asked here, for this session at most', async t => {
  const c = await setup(t, { answer: choose('suggestion-0') });
  await c.initialize();
  await c.open();
  await c.mode('bypassPermissions');
  assert.equal((await c.ask('Bash')).behavior, 'allow');
  for (let i = 0; i < 3; i++) assert.equal((await c.ask('Bash', {}, held)).behavior, 'deny');
  assert.equal(c.cards.length, 0);
  const suggestions = [rule('userSettings'), rule('projectSettings'), rule('localSettings'), { type: 'addDirectories', destination: 'session', directories: ['/x'] },
    { type: 'removeDirectories', destination: 'session', directories: ['/x'] }, { type: 'setMode', destination: 'session', mode: 'acceptEdits' }, rule('session')];
  const answer = await c.ask('Bash', {}, { ...held, suggestions });
  assert.deepEqual([answer.behavior, answer.updatedPermissions], ['allow', [rule('session')]]);
  assert.equal(c.cards.length, 1);
  assert.deepEqual(c.cards[0].params.options.map(option => option.optionId), ['allow-once', 'suggestion-0', 'deny']);
});

test('Claude\'s questions and its plan are asked in Nocturne; an approved plan goes back to the mode it was made from', async t => {
  let optionId = 'deny';
  const c = await setup(t, { answer: m => m.method === 'elicitation/create' ? { action: 'cancel' } : choose(optionId)() });
  await c.initialize();
  await c.open();
  await c.ask('AskUserQuestion', { questions: [{ question: '选一个', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] });
  assert.deepEqual(c.cards.map(card => card.method), ['elicitation/create']);
  await c.mode('bypassPermissions');
  await c.mode('plan');
  assert.equal((await c.ask('ExitPlanMode')).behavior, 'deny');
  assert.equal(c.session.current.mode, 'plan');
  optionId = 'allow-once';
  assert.deepEqual((await c.ask('ExitPlanMode')).updatedPermissions, [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }]);
  assert.equal(c.session.current.mode, 'bypassPermissions');
});

test('lent, the text added to an answer is its question\'s note and the pictures go into the turn that asked, which ends with them taken', async t => {
  const data = 'iVBORw0KGgo=';
  const c = await setup(t, { answer: () => ({ action: 'accept', content: { q0: 'A' }, _meta: { coda: { supplement: [
    { type: 'text', text: '看这张\n- /lent/alias.png' }, { type: 'image', mimeType: 'image/png', data }] } } }) });
  await c.initialize();
  await c.open();
  const prompt = c.request('session/prompt', { sessionId: c.sessionId, prompt: [{ type: 'text', text: 'manual' }] });
  while (!c.query.received.length) await delay(2, undefined, { signal: t.signal });
  const answer = await c.ask('AskUserQuestion', { questions: [{ question: '选一个', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] });
  assert.deepEqual(c.cards[0].params._meta, { coda: { supplement: { images: true } } });
  assert.deepEqual(answer.updatedInput.annotations, { 选一个: { notes: '看这张\n- /lent/alias.png' } });
  while (c.query.received.length < 2) await delay(2, undefined, { signal: t.signal });
  const [asked, sent] = c.query.received;
  assert.equal(sent.priority, 'next');
  assert.equal(sent.message.content.at(-1).source.data, data);
  // The result of its turn names both: the prompt is answered, nothing of it left to take.
  c.query.emit({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', user_message_uuids: [asked.uuid, sent.uuid], usage: {} });
  assert.deepEqual((await prompt).result, { stopReason: 'end_turn' });
  assert.equal(c.session.steering.size, 0);
});

const { SHELL: guestShell, CLAUDE_CODE_SHELL_PREFIX: prefix } = claudeDescriptor({ command: '/sdk/claude', args: [], env: { ANTHROPIC_API_KEY: 'k', SHELL: '/bin/zsh', CLAUDE_CODE_SHELL_PREFIX: '/lender/own' } }, '/home', { linux: false }).harness.env;
const quote = text => `'${text.replaceAll("'", `'"'"'`)}'`;
// As Claude Code 2.1.354 puts a command after the prefix: split at its last ` -`, the first part one word, the command one argument.
// `shell`: what the project machine runs for the one forwarded.
function forwarded(command, shell) {
  const at = prefix.lastIndexOf(' -');
  return `${quote(prefix.slice(0, at))} ${prefix.slice(at + 1).replace('exec zsh', `exec ${shell}`)} ${quote(command)}`;
}
const run = script => {
  const { status, stdout, stderr } = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, input: '' });
  return [status, stdout, stderr];
};

test('the shell prefix takes the guest\'s cwd file off and has the project machine\'s shell run the rest as it is', () => {
  const tail = '/workspace/view/home/.tmp/claude-1a2b-cwd';
  assert.equal(prefix.lastIndexOf(' -'), prefix.indexOf(' -c '));
  assert.equal(guestShell, '/bin/bash');
  assert.match(prefix, /; exec zsh "-c" "\$s"' sh$/);
  for (const shell of ['/bin/bash', '/bin/zsh', '/bin/sh'].filter(shell => existsSync(shell))) {
    for (const [command, status, output] of [
      ['exit 0', 0, ''], ['printf out; exit 7', 7, 'out'], [`printf '%s|' "a  b" 'c"d' "e'f" '$x' '\\n'`, 0, 'a  b|c"d|e\'f|$x|\\n|'],
      ['printf one\nprintf two', 0, 'onetwo'], ["printf 'b\\na\\n' | sort", 0, 'a\nb\n'], ["cat <<'EOF'\n$HOME `x` && pwd -P\nEOF", 0, '$HOME `x` && pwd -P\n'],
      ['printf %s "$0"', 0, shell], ['printf x && pwd -P >| /dev/null && printf y', 0, 'xy'],
    ]) for (const pwd of ['pwd -P', 'pwd \\-P', "pwd '-P'", 'pwd "-P"']) {
      const heredoc = command.includes('<<');
      const script = `eval ${quote(command)}${heredoc ? '' : ' < /dev/null'} && ${pwd} >| ${tail}`;
      assert.deepEqual(run(forwarded(script, shell)), [status, output, ''], `${shell} ${script}`);
    }
    // One that ends in another file is the command's own.
    assert.match(run(forwarded('printf x && pwd -P >| /workspace/view/other/claude-1-cwd', shell))[2], /workspace\/view\/other/);
  }
});

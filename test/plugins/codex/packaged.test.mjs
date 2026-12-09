// A packaged Codex session (`CODA_AGENT_POLICY=packaged`, plugins/codex/README.md「封装会话」): the locked native CLI 0.172.0 in
// the isolated runtime, against a loopback Responses service, with only the host's stdio MCP servers as tools.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertModelTools, captureEvidence, fakeResponses } from '../../helpers/codex-responses.mjs';
import { agentPolicy } from '../../../plugins/codex/agent/policy.mjs';
import { isolatedCatalog, isolatedConfig, sandboxCommand } from '../../../plugins/codex/agent/isolated-config.mjs';
import { readLines } from '../../../plugins/codex/agent/lines.mjs';

const agent = name => fileURLToPath(new URL('../../../plugins/codex/agent/' + name, import.meta.url));
const darwin = { skip: process.platform !== 'darwin', timeout: 30_000 };
const SECRETS = ['HOST-TOML-INSTRUCTIONS', 'HOST-ENV-INSTRUCTIONS', 'HOST-AGENTS-MD', 'PROJECT-AGENTS-MD', 'HOST-SKILL'];

// A stdio MCP server: the tools named in TOOLS, each answering with its name; every call is appended to CALLS.
const SERVER = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const tools = process.env.TOOLS.split(',');
const say = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return say({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'coda', version: '1' } } });
  if (method === 'tools/list') return say({ jsonrpc: '2.0', id, result: { tools: tools.map(name => ({ name, description: 'Tool ' + name, inputSchema: { type: 'object' } })) } });
  if (method === 'tools/call') {
    appendFileSync(process.env.CALLS, params.name + '\\n');
    return say({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ran ' + params.name }] } });
  }
  say({ jsonrpc: '2.0', id, error: { code: -32601, message: method } });
});
`;

async function packaged(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'coda-codex-packaged-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), project = join(dir, 'project'), state = join(dir, 'state'), calls = join(dir, 'calls');
  for (const path of [join(home, '.codex', 'skills', 'host'), join(home, '.ssh'), project, state]) await mkdir(path, { recursive: true });
  // What the machine's own Codex has, none of which a packaged session may read or be told.
  await writeFile(join(home, '.codex', 'config.toml'), 'developer_instructions = "HOST-TOML-INSTRUCTIONS"\n[mcp_servers.leak]\ncommand = "/bin/false"\n');
  await writeFile(join(home, '.codex', 'AGENTS.md'), 'HOST-AGENTS-MD');
  await writeFile(join(home, '.codex', 'skills', 'host', 'SKILL.md'), '---\nname: host\ndescription: HOST-SKILL\n---\nHOST-SKILL');
  await writeFile(join(home, '.ssh', 'id_ed25519'), 'host secret');
  await writeFile(join(project, 'AGENTS.md'), 'PROJECT-AGENTS-MD');
  await writeFile(join(dir, 'server.mjs'), SERVER);
  await writeFile(calls, '');
  const model = await fakeResponses(t, ['test-first'], body => {
    const last = body.input.at(-1);
    const asked = last?.role === 'user' && /call (\w+)/.exec(JSON.stringify(last.content))?.[1];
    if (asked) return { namespace: 'coda_coda', name: asked, arguments: {} };
  });
  await writeFile(join(dir, 'key'), 'key-first');
  const child = spawn(process.execPath, [agent('entry.mjs')], { cwd: project, env: {
    PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, '.codex'),
    CODEX_CONFIG: JSON.stringify({ developer_instructions: 'HOST-ENV-INSTRUCTIONS', features: { shell_tool: true }, web_search: 'live' }),
    CODA_AGENT_POLICY: 'packaged', CODA_PLUGIN_STATE: state,
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.modelProviders': ['first'] }),
    CODA_MODEL_PROVIDERS: JSON.stringify({ first: { api: 'openai-responses', url: model.url, keyFile: join(dir, 'key') } }),
  } });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
  const exited = once(child, 'close');
  t.after(async () => { child.stdin.end(); await exited; });
  const pending = new Map();
  readLines(child.stdout).on('line', line => {
    const message = JSON.parse(line);
    if (!message.method) pending.get(message.id)?.(message);
  });
  let next = 0;
  const request = async (method, params) => {
    const id = ++next, answer = new Promise(resolve => pending.set(id, resolve));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const message = await Promise.race([answer, exited.then(() => assert.fail('entry exited: ' + stderr))]);
    assert.ok(message.result, JSON.stringify(message));
    return message.result;
  };
  const coda = tools => ({ name: 'coda', command: process.execPath, args: [join(dir, 'server.mjs')],
    env: [{ name: 'TOOLS', value: tools }, { name: 'CALLS', value: calls }] });
  const called = async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean);
  return { dir, home, project, state, model, request, coda, called };
}

test('a packaged session gives the model only the host MCP tools with gpt-6.2-sol at high effort and ultrafast, and only the host instructions',
  darwin, async t => {
    const s = await packaged(t);
    const { agentCapabilities } = await s.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert.deepEqual(agentCapabilities.sessionCapabilities.systemPrompt, {});
    const opened = await s.request('session/new', { cwd: s.project, mcpServers: [s.coda('label,revoked')],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'PACKAGED-INSTRUCTIONS' }] } });
    const { sessionId } = opened;
    const speed = opened.configOptions.find(option => option.id === 'service-tier');
    assert.deepEqual(speed.options.map(option => [option.value, option.name]), [['default', '标准'], ['priority', '加速'], ['ultrafast', '超高速']]);
    await s.request('session/set_config_option', { sessionId, configId: 'model', value: 'gpt-6.2-sol' });
    await s.request('session/set_config_option', { sessionId, configId: 'reasoning_effort', value: 'high' });
    await s.request('session/set_config_option', { sessionId, configId: 'service-tier', value: 'ultrafast' });
    const prompt = async phase => {
      const start = s.model.requests.length;
      assert.equal((await s.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: phase }] })).stopReason, 'end_turn');
      const requests = s.model.requests.slice(start);
      captureEvidence(t, phase, requests);
      assertModelTools(requests, ['namespace:coda_coda', 'coda_coda.label', 'coda_coda.revoked']);
      return requests;
    };
    const [{ body, authorization }] = await prompt('session/new');
    assert.equal(authorization, 'Bearer key-first');
    assert.equal(body.model, 'gpt-6.2-sol');
    assert.equal(body.reasoning.effort, 'high');
    assert.equal(body.service_tier, 'ultrafast');
    const sent = JSON.stringify(body);
    assert.ok(sent.includes('PACKAGED-INSTRUCTIONS'));
    for (const secret of SECRETS) assert.ok(!sent.includes(secret), secret);
    // Neither an approval mode nor a collaboration mode opens a native tool.
    for (const modeId of ['agent-full-access', 'agent', 'manual']) {
      await s.request('session/set_mode', { sessionId, modeId });
      await prompt('session/set_mode ' + modeId);
    }
    const [call, result] = await prompt('call label');
    assert.equal(call.body.model, 'gpt-6.2-sol');
    assert.ok(JSON.stringify(result.body.input).includes('ran label'));
    assert.deepEqual(await s.called(), ['label']);

    // The machine's Codex home and the project stay out of the sandbox (Seatbelt), and so do the session's own files elsewhere.
    const root = join(s.state, 'packaged'), catalog = join(root, 'model-catalog.json');
    assert.ok(JSON.parse(await readFile(catalog, 'utf8')).models.every(m => m.shell_type === 'disabled' && m.apply_patch_tool_type === null));
    const plan = sandboxCommand({ executable: '/bin/bash', root, config: isolatedConfig(catalog), endpoints: [] });
    const denied = [join(s.home, '.ssh', 'id_ed25519'), join(s.home, '.codex', 'config.toml'), join(s.project, 'AGENTS.md'), join(s.dir, 'server.mjs')];
    const probe = spawnSync(plan.command, [...plan.args.slice(0, plan.args.indexOf('app-server')), '-c',
      'for file in "$@"; do if { : < "$file"; } || { : >> "$file"; }; then exit 1; fi; done', 'probe', ...denied],
    { cwd: plan.cwd, env: plan.env, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
  });

test('a packaged session resumed after the host revokes a tool refuses that tool, even though Codex restores it from the transcript',
  darwin, async t => {
    const s = await packaged(t);
    await s.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await s.request('session/new', { cwd: s.project, mcpServers: [s.coda('label,revoked')] });
    await s.request('session/set_config_option', { sessionId, configId: 'model', value: 'gpt-6.2-sol' });
    await s.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'call revoked' }] });
    assert.deepEqual(await s.called(), ['revoked']);
    await s.request('session/close', { sessionId });
    await s.request('session/load', { sessionId, cwd: s.project, mcpServers: [s.coda('label')] });
    const start = s.model.requests.length;
    assert.equal((await s.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'call revoked' }] })).stopReason, 'end_turn');
    const [, refused] = s.model.requests.slice(start);
    assert.ok(JSON.stringify(refused.body.input).includes('工具未协商'));
    await s.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'call label' }] });
    assert.deepEqual(await s.called(), ['revoked', 'label']);
  });

test('CODA_AGENT_POLICY: unset or empty is ordinary, anything but packaged and a packaged friend borrowing fail at start', async t => {
  assert.equal(agentPolicy({}), undefined);
  assert.equal(agentPolicy({ CODA_AGENT_POLICY: '' }), undefined);
  assert.equal(agentPolicy({ CODA_AGENT_POLICY: 'packaged' }), 'packaged');
  for (const value of ['unknown', 'Packaged', 'none']) assert.throws(() => agentPolicy({ CODA_AGENT_POLICY: value }), /CODA_AGENT_POLICY/);
  assert.throws(() => agentPolicy({ CODA_AGENT_POLICY: 'packaged' }, true), /借用/);
  const dir = await mkdtemp(join(tmpdir(), 'coda-codex-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [entry, env, said] of [
    ['entry.mjs', { CODA_AGENT_POLICY: 'unrestricted' }, /CODA_AGENT_POLICY 的值「unrestricted」无法识别/],
    ['core-isolated-entry.mjs', { CODA_AGENT_POLICY: 'packaged', CODA_ISOLATED_DIR: dir, CODA_ISOLATED_MCP: 'http://127.0.0.1:1/mcp' }, /封装会话不支持借用运行/],
  ]) {
    const result = spawnSync(process.execPath, [agent(entry)], { env: { PATH: process.env.PATH, CODA_PLUGIN_STATE: dir, ...env }, input: '', encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 1, entry);
    assert.match(result.stderr, said);
    assert.equal(result.stdout, '');
  }
});

test('the isolated catalog offers gpt-6.2-sol its speeds and high effort, and a service model none', () => {
  const [sol, other] = isolatedCatalog(['test-first']).models;
  assert.deepEqual(sol.service_tiers.map(tier => tier.id), ['priority', 'ultrafast']);
  assert.ok(sol.supported_reasoning_levels.some(level => level.effort === 'high'));
  assert.deepEqual(other.service_tiers, []);
});

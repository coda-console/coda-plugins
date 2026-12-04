// The OpenCode entry relays `opencode acp`, the CLI Coda hands it in CODA_TOOLS, with Coda's input unchanged; what the install
// command (scripts/install.mjs) says of the installer's end, against a stand-in installer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { install } from '../../../plugins/opencode/scripts/install.mjs';
import { AgentProcess } from '../../helpers/agent.mjs';
import { pluginDir } from '../plugin.mjs';
import { relaysInstructions } from '../relay.mjs';

const manifest = JSON.parse(readFileSync(join(pluginDir('opencode'), 'package.json'), 'utf8'));
const fixture = fileURLToPath(new URL('../relay-fixture.mjs', import.meta.url));
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
// A CLI at `path` that is relay-fixture with `marker` ahead of its arguments, so that what ran can be told from its argv.
function cliAt(path, marker) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${marker} "$@"\n`, { mode: 0o755 });
}
// The entry as Coda runs it, in a temporary HOME, with `tools` as CODA_TOOLS (none: the variable is not set).
function entryIn(t, home, tools, onMessage) {
  const env = { ...process.env, HOME: home, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('opencode') };
  delete env.CODA_TOOLS;
  if (tools !== undefined) env.CODA_TOOLS = tools;
  const peer = new AgentProcess({ command: manifest.contributes.agents[0].command, cwd: home, env, onMessage });
  t.after(async () => { await peer.terminate(1500); peer.kill(); });
  return peer;
}
const homeFor = t => { const home = mkdtempSync(join(tmpdir(), 'coda-opencode-entry-')); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };

test('the entry relays opencode acp from the CLI in CODA_TOOLS and forwards Coda instructions unchanged', t =>
  relaysInstructions(t, 'opencode', 'bin/opencode', ['acp'], { list: {} }, { tool: 'opencode' }));

test('the entry starts the CLI in CODA_TOOLS, not the one in ~/.opencode/bin', async t => {
  const home = homeFor(t), chosen = join(home, 'chosen/opencode');
  cliAt(join(home, '.opencode/bin/opencode'), 'home'); cliAt(chosen, 'chosen');
  const messages = [], peer = entryIn(t, home, JSON.stringify({ opencode: chosen }), m => messages.push(m));
  await peer.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeout: 5000 });
  await peer.request('session/new', { cwd: home, mcpServers: [] }, { timeout: 5000 });
  await peer.request('session/prompt', { sessionId: 'native', prompt: [{ type: 'text', text: 'hi' }] }, { timeout: 5000 });
  assert.deepEqual(JSON.parse(messages.find(m => m.params?.update?.content).params.update.content.text).argv, ['chosen', 'acp']);
});

for (const [why, tools] of [['not set', undefined], ['not JSON', 'not json'], ['without opencode', '{"git":"/usr/bin/git"}'], ['an empty path', '{"opencode":""}']])
  test(`the entry says Coda did not hand over the CLI and starts none when CODA_TOOLS is ${why}`, async t => {
    const home = homeFor(t), ran = join(home, 'ran');
    mkdirSync(join(home, '.opencode/bin'), { recursive: true });
    writeFileSync(join(home, '.opencode/bin/opencode'), `#!/bin/sh\ntouch ${quote(ran)}\n`, { mode: 0o755 });
    const peer = entryIn(t, home, tools);
    assert.equal((await peer.exited).code, 1);
    assert.match(peer.stderr, /Coda 没有交来 OpenCode CLI 的路径.*CODA_TOOLS/);
    assert.equal(existsSync(ran), false);
  });

test('the install command ends well when the installer does, and says how when it fails', () => {
  assert.equal(install(() => ({ status: 0 })), null);
  assert.match(install(() => ({ status: 22 })), /安装器失败.*退出码 22/);
  assert.match(install(() => ({ status: null, signal: 'SIGTERM' })), /退出码 SIGTERM/);
});

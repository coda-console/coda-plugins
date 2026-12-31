import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nativeCodex } from '../../../plugins/codex/agent/isolated-config.mjs';
import { AgentProcess, clientCapabilities } from '../../helpers/agent.mjs';
import { fakeResponses, requestTools } from '../../helpers/codex-responses.mjs';
import { manifest } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';

test('native Codex omits saved memory and shared input history but resumes the same thread after restart', async t => {
  const home = await mkdtemp(join(tmpdir(), 'coda-codex-memory-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const model = await fakeResponses(t, []);
  const env = { HOME: home, CODEX_HOME: home, PATH: process.env.PATH,
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
    CODA_PLUGIN_PATH: pluginDir('codex'), CODA_NODE: process.execPath };
  const catalog = join(home, 'models.json');
  await writeFile(catalog, execFileSync(nativeCodex(), ['debug', 'models', '--bundled'], { cwd: home, env, maxBuffer: 64 << 20 }));
  const config = `chatgpt_base_url = "${model.url}/backend-api"
openai_base_url = "${model.url}"
check_for_update_on_startup = false
cli_auth_credentials_store = "file"
model_catalog_json = ${JSON.stringify(catalog)}
[features]
apps = false
plugins = false
memories = true
[memories]
use_memories = true
generate_memories = true
dedicated_tools = true
[history]
persistence = "save-all"
`;
  await writeFile(join(home, 'config.toml'), config);
  await writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fake-local-only' }));
  await mkdir(join(home, 'memories'));
  const marker = 'old-memory-should-stay-out';
  await writeFile(join(home, 'memories/memory_summary.md'), marker);
  const run = async (text, previous) => {
    const proc = new AgentProcess({ command: manifest('codex').contributes.agents[0].command, cwd: home, env });
    const request = async (method, params) => {
      const reply = await proc.request(method, params, { timeout: 20000 });
      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      return reply.result;
    };
    try {
      await request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() });
      const opened = await request(previous ? 'session/load' : 'session/new', { cwd: home, mcpServers: [], sessionId: previous });
      const sessionId = previous ?? opened.sessionId;
      await request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      return sessionId;
    } finally { await proc.terminate(1500); proc.kill(); }
  };
  const id = await run('first-turn-marker');
  await run('second-turn-marker', id);
  const followup = model.requests.find(({ body }) => JSON.stringify(body).includes('second-turn-marker'));
  assert.ok(followup);
  assert.match(JSON.stringify(followup.body.input), /first-turn-marker/);
  for (const { body } of model.requests) {
    assert.ok(!JSON.stringify(body).includes(marker));
    assert.deepEqual(requestTools(body).filter(tool => /memory|session_search/.test(tool.name)), []);
  }
  assert.equal(existsSync(join(home, 'history.jsonl')), false);
  assert.equal(await readFile(join(home, 'config.toml'), 'utf8'), config);
});

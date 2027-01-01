// The real entry against the fixture app-server, with model services chosen, for the tests of the sessions that run on them.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { pluginEnv } from '../command.mjs';

export const magpie = { plugin: 'magpie', title: 'Magpie · OpenAI Responses', api: 'openai-responses', url: 'http://127.0.0.1:3425/v1' };
export const provided = (services, chosen = Object.keys(services)) => ({ CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.modelProviders': chosen }), CODA_MODEL_PROVIDERS: JSON.stringify(services) });
const INSTRUCTED = { systemPrompt: { mode: 'append', content: [{ type: 'text', text: '# Coda' }] } };

// A state directory, a stand-in service that lists `fake/alpha`, and `start(env, clientCapabilities)`: the entry as a process there.
export async function serviceHost(t, path = '/v1') {
  const root = mkdtempSync(join(tmpdir(), 'coda-codex-service-')), state = join(root, 'plugin-state');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const server = createServer((_, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ data: [{ id: 'fake/alpha' }] })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}${path}`;
  writeFileSync(join(root, 'key'), 'sk-service');
  // The fixture's first turn in a state directory dies; here it has died already.
  writeFileSync(join(root, 'died'), '');
  const codex = join(root, 'codex');
  writeFileSync(codex, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fileURLToPath(new URL('./app-server-fixture.mjs', import.meta.url)))}\n`);
  chmodSync(codex, 0o755);
  const read = name => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  async function start(env = {}, clientCapabilities = {}) {
    const entry = fileURLToPath(new URL('../../../plugins/codex/agent/entry.mjs', import.meta.url));
    const child = spawn(process.execPath, [entry], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
      env: pluginEnv('codex', { CODEX_PATH: codex, FAKE_CODEX_STATE: root, CODEX_HOME: join(root, 'home'), CODA_PLUGIN_STATE: state,
        ...provided({ 'magpie/responses': { ...magpie, url, keyFile: join(root, 'key') } }), ...env }) });
    t.after(() => child.kill('SIGKILL'));
    const out = [], ended = once(child, 'exit'), entered = { out, ended, logged: '', sessionId: null };
    let rest = '', next = 0;
    child.stderr.setEncoding('utf8').on('data', chunk => { entered.logged += chunk; });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const lines = (rest + chunk).split('\n'); rest = lines.pop();
      for (const line of lines) out.push(JSON.parse(line));
    });
    const write = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const request = async (method, params) => {
      const id = `coda-${++next}`;
      write({ id, method, params });
      for (let i = 0; i < 2000; i++) { const answer = out.find(m => m.id === id && !m.method); if (answer) return answer; await delay(5); }
      throw new Error(`${method} 没有回答`);
    };
    await request('initialize', { protocolVersion: 1, clientCapabilities });
    return Object.assign(entered, { request, write,
      async open() {
        const { result } = await request('session/new', { cwd: root, mcpServers: [], ...INSTRUCTED });
        entered.sessionId = result.sessionId;
        return result;
      },
      load(sessionId, method = 'session/load') { entered.sessionId = sessionId; return request(method, { sessionId, cwd: root, mcpServers: [], ...INSTRUCTED }); },
      cancel: () => write({ method: 'session/cancel', params: { sessionId: entered.sessionId } }),
      set: value => request('session/set_config_option', { sessionId: entered.sessionId, configId: 'model', value }),
      prompt: text => request('session/prompt', { sessionId: entered.sessionId, prompt: [{ type: 'text', text }] }),
      async stop() { child.stdin.end(); await ended; } });
  }
  return { root, state, url, start, read,
    // The session's own: not the ephemeral thread and structured turn codex-acp titles the session with.
    threads: () => read('threads.ndjson').filter(t => !t.params.ephemeral),
    moves: () => read('threads.ndjson').filter(t => ['thread/resume', 'thread/fork'].includes(t.method)), turns: () => read('prompts.ndjson').filter(p => !p.outputSchema) };
}

// The entry with a session open in it.
export async function entryOnService(t, env = {}, path = '/v1', clientCapabilities = {}) {
  const host = await serviceHost(t, path), entry = await host.start(env, clientCapabilities);
  return { ...host, ...entry, opened: await entry.open() };
}

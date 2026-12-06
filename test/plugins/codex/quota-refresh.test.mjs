import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AgentProcess, clientCapabilities } from '../../helpers/agent.mjs';
import { createMockCoda } from '../../helpers/mock-coda.mjs';
import { manifest, pluginEnv } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { activate, deactivate } from '../../../plugins/codex/main.mjs';

test('a fresh quota notification in the real Codex adapter requests a new reading of the local resource', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'coda-codex-quota-'));
  const program = join(dir, 'codex'), kind = 'coda/resource@1';
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const fixture = fileURLToPath(new URL('./app-server-fixture.mjs', import.meta.url));
  writeFileSync(program, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + '\n', { mode: 0o700 });
  writeFileSync(join(dir, 'died'), '');
  const mock = createMockCoda({ plugin: { id: 'codex', state: dir, protocols: manifest('codex').contributes.protocols } });
  let proc;
  t.after(async () => {
    if (proc) { await proc.terminate(1000); proc.kill(); }
    await deactivate();
    mock.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const [login] = await mock.coda.replace(kind, [{ key: 'login', spec: { type: 'login', title: 'Codex', resources: [] } }]);
  const refresh = Promise.withResolvers(), actions = [];
  mock.coda.call = async (...args) => { actions.push(args); refresh.resolve(args); };
  await activate(mock.coda);
  proc = new AgentProcess({ command: 'exec ' + quote(process.execPath) + ' ' + quote(join(pluginDir('codex'), 'agent/entry.mjs')), cwd: dir,
    env: pluginEnv('codex', { CODEX_PATH: program, FAKE_CODEX_STATE: dir, CODEX_HOME: join(dir, 'home'), CODA_PLUGIN_STATE: dir }) });
  const request = async (method, params) => {
    const reply = await proc.request(method, params, { timeout: 4000 });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result;
  };
  await request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() });
  const { sessionId } = await request('session/new', { cwd: dir, mcpServers: [] });
  const prompt = text => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  await prompt('no quota notification');
  assert.deepEqual(actions, []);
  await prompt('fresh-codex-quota');
  const answer = await Promise.race([refresh.promise, delay(2000, null, { ref: false })]);
  assert.deepEqual(answer, [{ kind, id: login.id }, 'act', { action: 'refresh-quota', args: {} }]);
  assert.equal(actions.length, 1);
});

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const { scenario = 'ok', expectedPrompt } = JSON.parse(process.env.CODA_PLUGIN_SETTINGS);
const stored = join(process.env.CODA_PLUGIN_STATE, 'session.json');
const sessionId = 'runtime-session';
const modes = ['ask', 'auto', 'full', 'safe'].filter(mode => scenario !== 'missing-mode' || mode !== 'safe');
const configs = [
  { id: 'mode', name: 'Mode', type: 'select', category: 'mode', currentValue: 'ask',
    options: [{ group: 'modes', name: 'Modes', options: modes.map(value => ({ value, name: value })) }] },
  { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'fixture',
    options: [{ value: 'fixture', name: 'Fixture', ...(scenario === 'bad-config' && { _meta: { coda: { default: 'yes' } } }) }] },
];
let instructions, restored = false, turns = 0, pending;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = text => send({ method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const wait = state => send({ method: '_coda/wait', params: { sessionId, waitId: 'work', state } });
const finish = (id, stopReason = 'end_turn') => send({ id, result: { stopReason } });

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      assert.equal(params.protocolVersion, 1);
      assert.ok(params.clientCapabilities._meta.coda.waits);
      send({ id, result: { protocolVersion: scenario === 'wrong-version' ? 99 : 1, authMethods: [], agentCapabilities: {
        _meta: { coda: { waits: scenario === 'bad-extension' ? true : {}, probe: {} } },
        loadSession: true, ...(scenario !== 'fallback' && { sessionCapabilities: { systemPrompt: {} } }),
      } } });
      break;
    case 'session/new':
      if (scenario === 'signed-out') {
        send({ id, error: { code: -32000, message: 'fixture signed out' } });
      } else if (params._meta?.coda?.probe === true) {
        if (scenario === 'probe-work') wait('waiting');
        send({ id, result: { sessionId: 'probe', configOptions: configs } });
      } else {
        instructions = params.systemPrompt?.content[0].text;
        writeFileSync(stored, JSON.stringify({ sessionId, pid: process.pid, cwd: params.cwd, instructions }));
        send({ id, result: { sessionId, configOptions: configs } });
      }
      break;
    case 'session/load': {
      const saved = JSON.parse(readFileSync(stored, 'utf8'));
      assert.equal(params.sessionId, saved.sessionId);
      assert.equal(params.cwd, saved.cwd);
      assert.notEqual(process.pid, saved.pid);
      assert.equal(params.systemPrompt?.content[0].text, saved.instructions);
      restored = true;
      send({ id, result: scenario === 'bad-load' ? { sessionId: 'different' } : {} });
      break;
    }
    case 'session/prompt': {
      assert.equal(params.sessionId, sessionId);
      turns++;
      const text = params.prompt.at(-1).text;
      if (restored) {
        assert.equal(text, expectedPrompt);
        finish(id);
      } else if (turns === 1) {
        assert.equal(text, 'What is the Coda check word?');
        const source = instructions ?? params.prompt[0].text;
        if (!instructions) assert.match(source, /<coda-session-instructions>/);
        update(scenario === 'bad-instructions' ? 'missing' : /exactly (coda-[a-f0-9]+)/.exec(source)[1]);
        finish(id);
      } else {
        assert.equal(text, expectedPrompt);
        if (turns === 2) {
          wait('waiting');
          wait(scenario === 'bad-wait' ? 'broken' : 'done');
          finish(id);
        } else if (scenario === 'early-turn') finish(id);
        else pending = id;
      }
      break;
    }
    case 'session/cancel':
      assert.equal(params.sessionId, sessionId);
      assert.ok(pending);
      finish(pending, scenario === 'bad-cancel' ? 'end_turn' : 'cancelled');
      break;
    default: assert.fail(method);
  }
});

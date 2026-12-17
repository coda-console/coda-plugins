import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AgentProcess } from '../../helpers/agent.mjs';
import { imageBlock, mcpFixture, textBlock } from '../../../scripts/lib/plugin-runtime/sealed-mcp.mjs';
import { blocks, hasImage, modelFixture, outputFor } from '../../../scripts/lib/plugin-runtime/sealed-model.mjs';

const plugin = resolve(import.meta.dirname, '../../../plugins/pi');
const pi = join(plugin, 'node_modules/.bin/pi');
const { isolated, modes } = JSON.parse(readFileSync(join(plugin, 'package.json'))).contributes.agents[0];

test('isolated Pi sends literal turns, exact instructions and only current MCP tools across cold load',
  { skip: !existsSync(pi) && 'install Pi devDependency' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-sealed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectEnvironment = { machineName: 'xiaomi', root: '/root', platform: 'linux', osVersion: 'Debian 12', loginShell: '/bin/bash' };
  const mcp = await mcpFixture({ business: true, named: 'transient', projectEnvironment });
  t.after(() => mcp.close());
  const env = {
    PATH: process.env.PATH, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: plugin,
    CODA_ISOLATED_DIR: dir, CODA_ISOLATED_MCP: mcp.url,
  };
  const settings = { 'pi.commandPath': pi, 'pi.extraArgs': '--invalid-flag',
    'pi.providers': { local: { source: 'sealed-messages', vision: true, reasoning: false },
      second: { source: 'sealed-responses', vision: true } } };
  const model = await modelFixture(env, settings, {}, dir, () => mcp.unready.listed, true);
  t.after(() => model.close());
  let sessionId;
  for (const load of [false, true]) {
    const updates = [];
    const proc = new AgentProcess({ command: isolated.command, env, cwd: dir, onMessage: m => updates.push(m.params.update) });
    const ask = async (method, params) => {
      const { result, error } = await proc.request(method, params, { timeout: 15000 });
      assert.ifError(error && new Error(error.message + '\n' + proc.stderr));
      return result;
    };
    try {
      const timeZone = projectEnvironment.timeZone = load ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
      await ask('initialize', { _meta: { coda: { friendMcpNames: mcp.names, providerMcpNames: ['coda.workspace-files'] } } });
      const instructions = load ? ['new rules', 'second block'] : ['  literal rules\n'];
      const info = await ask(load ? 'session/load' : 'session/new', {
        sessionId, systemPrompt: { mode: load ? 'append' : 'replace', content: instructions.map(textBlock) },
      });
      sessionId ??= info.sessionId;
      assert.equal(info.sessionId, sessionId);
      const mode = { sessionId, configId: 'mode' };
      assert.equal(modes.full, 'pi');
      assert.deepEqual(await ask('session/set_config_option', { ...mode, value: modes.full }), { configOptions: info.configOptions });
      const { error } = await proc.request('session/set_config_option', { ...mode, value: 'manual' });
      assert.equal(error.code, -32602);
      assert.equal(info.configOptions.find(o => o.id === 'model').currentValue, 'local/coda-sealed-messages');
      const turn = async tool => {
        const phase = model.begin(tool);
        const prompt = [textBlock('/plan literal'), imageBlock(mcp.images.prompt)];
        const result = await ask('session/prompt', { sessionId, prompt });
        model.end();
        assert.equal(result.stopReason, 'end_turn');
        const request = phase.requests[0];
        assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['named_probe', ...(load ? ['tool_b', 'tool_c'] : ['tool_a', 'tool_b'])]);
        const date = new Date().toLocaleDateString('sv-SE', { timeZone });
        const context = `本会话的文件操作和命令都在xiaomi上执行（linux Debian 12，shell：/bin/bash），工作区：/root。\n当前日期：${date}（${timeZone}）。`;
        assert.deepEqual(request.body.system.map(block => block.text), [[...instructions, context].join('\n\n')]);
        assert.deepEqual(mcp.forbidden, []);
        if (load) assert.ok(request.body.messages.length > 1, 'restored transcript');
        const user = request.body.messages.at(-1);
        assert.ok(hasImage(user, mcp.images.prompt));
        assert.equal(user.content[0].text, '/plan literal');
        return outputFor(phase.requests.at(-1), phase.id);
      };
      const output = await turn('tool_a');
      if (load) {
        assert.equal(output.is_error, true);
        assert.deepEqual(mcp.calls, []);
        await turn('tool_c');
        assert.equal(mcp.calls[0].tool, 'tool_c');
        await ask('session/load', { sessionId, _meta: { coda: { friendMcpNames: [], providerMcpNames: [] } } });
        await ask('session/set_model', { sessionId, modelId: 'second/coda-sealed-responses' });
        const empty = model.begin(null);
        await ask('session/prompt', { sessionId, prompt: [textBlock('/bash hello')] });
        model.end();
        const [{ body, tools }] = empty.requests;
        assert.deepEqual(tools, []);
        assert.equal(body.model, 'coda-sealed-responses');
        const system = body.input.filter(item => ['system', 'developer'].includes(item.role));
        assert.deepEqual(system.map(item => item.content), [
          `Use only the tools provided in this session when needed to answer the user.\n\n当前日期：${new Date().toISOString().slice(0, 10)}。`,
        ]);
      } else {
        assert.ok(hasImage(output, mcp.images.large));
        assert.equal((await turn('tool_b')).is_error, true);
        assert.deepEqual(updates.filter(u => u.rawInput).map(u => u.rawInput), [{ key: 'tool_a' }, { key: 'tool_b' }]);
        assert.deepEqual(updates.filter(u => u.rawOutput).map(u => u.status), ['completed', 'failed']);
        assert.deepEqual(mcp.calls.splice(0).map(call => call.tool), ['tool_a', 'tool_b']);
        const hold = { entered: Promise.withResolvers(), closed: Promise.withResolvers() };
        model.begin(null, hold);
        const pending = ask('session/prompt', { sessionId, prompt: [textBlock('hold')] });
        await Promise.race([hold.entered.promise, pending]);
        proc.notify('session/cancel', { sessionId });
        assert.equal((await pending).stopReason, 'cancelled');
        model.end();
        mcp.revise();
      }
    } finally {
      if (await proc.closeInput(3000) === null) proc.kill();
    }
  }
});

// Pi sees only what the listing declares: a text-only entry makes it swap the user's and the tool's images for its placeholders.
for (const [modalities, image] of [[['text'], false], [['text', 'image'], true]]) {
  test(`isolated Pi follows the listed input_modalities ${JSON.stringify(modalities)} when vision is not set`,
    { skip: !existsSync(pi) && 'install Pi devDependency' }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-modalities-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const mcp = await mcpFixture({ business: true, named: 'transient' });
    t.after(() => mcp.close());
    const env = { PATH: process.env.PATH, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: plugin,
      CODA_ISOLATED_DIR: dir, CODA_ISOLATED_MCP: mcp.url };
    const settings = { 'pi.commandPath': pi, 'pi.providers': { local: { source: 'sealed-messages', reasoning: false } } };
    const model = await modelFixture(env, settings, {}, dir, () => mcp.unready.listed, true, modalities);
    t.after(() => model.close());
    const proc = new AgentProcess({ command: isolated.command, env, cwd: dir, onMessage: () => {} });
    const ask = async (method, params) => {
      const { result, error } = await proc.request(method, params, { timeout: 15000 });
      assert.ifError(error && new Error(error.message + '\n' + proc.stderr));
      return result;
    };
    try {
      await ask('initialize', { _meta: { coda: { friendMcpNames: mcp.names } } });
      const { sessionId } = await ask('session/new', { systemPrompt: { mode: 'replace', content: [textBlock('rules')] } });
      const phase = model.begin('tool_a');
      await ask('session/prompt', { sessionId, prompt: [textBlock('look'), imageBlock(mcp.images.prompt)] });
      model.end();
      // The first request carries the user's image, the last also the tool's images.
      assert.ok(phase.requests.length >= 2);
      const placeholders = request => JSON.stringify(request.body.messages).match(/\((?:tool )?image omitted: model does not support images\)/g) ?? [];
      if (image) {
        assert.ok(hasImage(phase.requests[0].body.messages, mcp.images.prompt));
        assert.ok(hasImage(phase.requests.at(-1).body.messages, mcp.images.large));
        for (const request of phase.requests) assert.deepEqual(placeholders(request), []);
      } else {
        for (const request of phase.requests) {
          assert.deepEqual(blocks(request.body.messages, ['image']), []);
          assert.ok(placeholders(request).includes('(image omitted: model does not support images)'));
        }
        assert.ok(placeholders(phase.requests.at(-1)).includes('(tool image omitted: model does not support images)'));
      }
    } finally {
      if (await proc.closeInput(3000) === null) proc.kill();
    }
  });
}

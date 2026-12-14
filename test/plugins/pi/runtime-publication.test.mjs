import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, deactivate } from '../../../plugins/pi/main.mjs';
import { json, loopback } from '../../../scripts/lib/plugin-runtime/sealed-http.mjs';

test('Pi publishes the local native agent and refreshes readiness, models and vision on changes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-runtime-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const command = join(directory, 'pi');
  writeFileSync(command, '#!/bin/sh\necho 1.5.2\n', { mode: 0o755 });
  const service = await loopback((_req, res) => json(res, { data: [{ id: 'org/chat' }] }));
  t.after(() => service.close());
  const settings = { 'pi.commandPath': command, 'pi.providers': { cloud: { source: 'proxy', visionModels: ['org/chat'] } } };
  const native = { id: 'native', local: true, plugin: 'coda', spec: { plugin: 'pi', agent: 'pi' } };
  let change, spec;
  const kind = 'coda/agent-runtime@1';
  const coda = {
    settings: { onChange(fn) { change = fn; return { dispose() { change = null; } }; } },
    async list(type, options) {
      assert.equal(type, 'coda/agent@1');
      assert.deepEqual(options, { scope: 'local' });
      return [{ ...native, plugin: 'other', id: 'wrong' }, { ...native, local: false, id: 'remote' }, native];
    },
    spawn(file, args) {
      const child = spawn(file, args, { env: { PATH: process.env.PATH, CODA_PLUGIN_SETTINGS: JSON.stringify(settings),
        CODA_MODEL_PROVIDERS: JSON.stringify({ proxy: { url: service.url } }) } });
      child.exited = new Promise(resolve => child.once('close', code => resolve({ code })));
      return child;
    },
    async put(resource, record) {
      assert.deepEqual(resource, { kind, key: 'local' });
      spec = record.spec;
    },
    async replace(type, records) {
      assert.equal(type, kind);
      assert.deepEqual(records, []);
      spec = null;
    },
  };
  await activate(coda);
  t.after(deactivate);
  assert.equal(spec.nativeAgent, native.id);
  assert.equal(spec.agent, 'pi');
  assert.equal(spec.defaultModel, 'cloud/org/chat');
  assert.deepEqual(spec.efforts, spec.models[0].efforts);
  assert.ok(spec.efforts.some(e => e.id === 'medium'));
  assert.deepEqual(spec.capabilities, { isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
    modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: [] });
  assert.deepEqual(spec.readiness, { installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'ready' } });
  settings['pi.providers'] = {};
  writeFileSync(command, '#!/bin/sh\necho 1.5.1\n');
  await change();
  assert.deepEqual(spec.models, []);
  assert.equal(spec.defaultModel, '');
  assert.deepEqual(spec.capabilities.modalities, { imageInput: false, imageToolResult: false });
  assert.deepEqual(spec.readiness, { installed: false, published: true, credentials: { state: 'missing' }, catalog: { state: 'empty' } });
  native.local = false;
  await change();
  assert.equal(spec, null);
});

test('Pi retries invalid_input with the base spec and remembers it until deactivation', async t => {
  let change;
  const specs = [];
  const coda = {
    settings: { onChange(fn) { change = fn; return { dispose() { change = null; } }; } },
    async list() { return [{ id: 'native', local: true, plugin: 'coda', spec: { plugin: 'pi', agent: 'pi' } }]; },
    spawn() {
      const catalog = { models: [{ id: 'cloud/chat' }], defaultModel: 'cloud/chat', efforts: [] };
      return { stdin: { end() {} }, stderr: { resume() {} }, stdout: Readable.from([JSON.stringify(catalog)]), exited: { code: 0 } };
    },
    async put(_, { spec }) {
      specs.push(spec);
      if (spec.capabilities) throw Object.assign(new Error('unsupported fields'), { code: 'invalid_input' });
    },
  };
  await activate(coda);
  t.after(deactivate);
  await change();
  const [{ capabilities, readiness, ...base }, ...published] = specs;
  assert.ok(capabilities && readiness);
  assert.equal(base.nativeAgent, 'native');
  assert.equal(base.defaultModel, 'cloud/chat');
  assert.deepEqual(published, [base, base]);
});

test('failed Pi activation disposes its settings subscription', async () => {
  let disposed = 0;
  await assert.rejects(activate({
    settings: { onChange() { return { dispose() { disposed++; } }; } },
    async list() { throw new Error('listing failed'); },
  }), /listing failed/);
  assert.equal(disposed, 1);
});

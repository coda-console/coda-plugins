import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, deactivate } from '../../../plugins/pi/main.mjs';
import { json, loopback } from '../../../scripts/lib/plugin-runtime/sealed-http.mjs';

const kind = 'coda/agent-runtime@1';
const record = { kind, id: 'runtime' };
const machine = 'peer';
const participant = 'bc85edf1-a64a-4c94-8738-06ef21a5f513';
const request = { record, caller: { machine }, principal: ['backend', machine], authorizationId: null };

function runtimeHost() {
  const handlers = new Map();
  function register(type, name, fn) {
    assert.equal(type, kind);
    handlers.set(name, fn);
    return { dispose() { handlers.delete(name); } };
  }
  return {
    handlers,
    protocols: { register },
    handle: register,
    settings: { onChange: fn => register(kind, 'change', fn) },
    error: (code, message, options) => Object.assign(new Error(message), { code, ...options }),
    async list() { return [{ id: 'native', local: true, plugin: 'coda', spec: { plugin: 'pi', agent: 'pi' } }]; },
    spawn() {
      const catalog = { models: [{ id: 'cloud/chat' }], defaultModel: 'cloud/chat', efforts: [] };
      return { stdin: { end() {} }, stderr: { resume() {} }, stdout: Readable.from([JSON.stringify(catalog)]), exited: { code: 0 } };
    },
    async put() { return record; },
  };
}

test('Pi publishes the local native agent and refreshes readiness, models and vision on changes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-runtime-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const command = join(directory, 'pi');
  writeFileSync(command, '#!/bin/sh\necho 1.5.2\n', { mode: 0o755 });
  const service = await loopback((_req, res) => json(res, { data: [{ id: 'org/chat' }] }));
  t.after(() => service.close());
  const settings = { 'pi.commandPath': command, 'pi.providers': { cloud: { source: 'proxy' } } };
  const native = { id: 'native', local: true, plugin: 'coda', spec: { plugin: 'pi', agent: 'pi' } };
  let spec;
  const coda = {
    ...runtimeHost(),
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
    async put(resource, { spec: published }) {
      assert.deepEqual(resource, { kind, key: 'local' });
      spec = published;
      return record;
    },
    async replace(type, records) {
      assert.equal(type, kind);
      assert.deepEqual(records, []);
      spec = null;
    },
  };
  await activate(coda);
  t.after(deactivate);
  const change = coda.handlers.get('change');
  assert.equal(spec.nativeAgent, native.id);
  assert.equal(spec.agent, 'pi');
  assert.equal(spec.defaultModel, 'cloud/org/chat');
  assert.deepEqual(spec.efforts, spec.models[0].efforts);
  assert.ok(spec.efforts.some(e => e.id === 'medium'));
  assert.deepEqual(spec.capabilities, { isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
    modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: [] });
  assert.deepEqual(spec.readiness, { installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'ready' } });
  const cloud = settings['pi.providers'].cloud;
  cloud.vision = false;
  await change();
  assert.deepEqual(spec.capabilities.modalities, { imageInput: false, imageToolResult: false });
  cloud.visionModels = ['org/chat'];
  await change();
  assert.deepEqual(spec.capabilities.modalities, { imageInput: true, imageToolResult: true });
  cloud.visionModels = 'cloud/org/chat';
  await change();
  assert.deepEqual(spec.capabilities.modalities, { imageInput: false, imageToolResult: false });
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
  assert.equal(await coda.handlers.get('execution-grant')(request), null);
  await assert.rejects(coda.handlers.get('forget')({ participant }, request), { code: 'forbidden' });
});

test('Pi retries invalid_input with the base spec and remembers it until deactivation', async t => {
  const specs = [];
  const coda = {
    ...runtimeHost(),
    async put(_, { spec }) {
      specs.push(spec);
      if (spec.capabilities) throw Object.assign(new Error('unsupported fields'), { code: 'invalid_input' });
      return record;
    },
  };
  await activate(coda);
  t.after(deactivate);
  await coda.handlers.get('change')();
  assert.equal((await coda.handlers.get('execution-grant')(request)).id, record.id);
  const [{ capabilities, readiness, ...base }, ...published] = specs;
  assert.ok(capabilities && readiness);
  assert.equal(base.nativeAgent, 'native');
  assert.equal(base.defaultModel, 'cloud/chat');
  assert.deepEqual(published, [base, base]);
});

test('Pi registers before publication and releases all registrations on shutdown or activation failure', async () => {
  const coda = runtimeHost();
  coda.list = async () => [];
  coda.replace = async () => {};
  await activate(coda);
  assert.equal(await coda.handlers.get('execution-grant')(request), null);
  await assert.rejects(coda.handlers.get('forget')({ participant }, request), { code: 'forbidden' });
  await deactivate();
  assert.equal(coda.handlers.size, 0);

  coda.list = async () => { throw new Error('listing failed'); };
  await assert.rejects(activate(coda), /listing failed/);
  assert.equal(coda.handlers.size, 0);
});

test('Pi grants only the current runtime to the matching same-space backend', async t => {
  const coda = runtimeHost();
  await activate(coda);
  t.after(deactivate);
  const grant = coda.handlers.get('execution-grant');
  for (const authorizationId of [null, record.id]) {
    assert.deepEqual(await grant({ ...request, authorizationId }),
      { id: record.id, from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER });
  }
  for (const patch of [
    { record: { kind, id: 'unknown' } }, { record: { kind: 'other', id: record.id } },
    { authorizationId: 'other' }, { principal: ['backend', 'other'] }, { principal: ['friend', machine] },
    { caller: { machine, friend: {} } }, { caller: { machine, delegatedFriend: {} } },
    { caller: { machine, plugin: 'coda' } }, { caller: { machine, role: 'client' } }, { caller: { machine, local: true } },
  ]) assert.equal(await grant({ ...request, ...patch }), null);
});

test('Pi coalesces Core forget calls and stops the scoped participant before removing its directory', async t => {
  const state = mkdtempSync(join(tmpdir(), 'pi-forget-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const scope = JSON.stringify(['core', machine, record.id]);
  const directory = join(state, 'isolated-sessions', createHash('sha256').update(scope).digest('hex'), participant);
  const calls = [];
  const coda = runtimeHost();
  coda.plugin = { state };
  coda.isolated = { async stop(args) {
    assert.ok(existsSync(directory));
    calls.push(args);
  } };
  await activate(coda);
  t.after(deactivate);
  const forget = coda.handlers.get('forget');
  for (const caller of [{ machine, plugin: 'coda' }, { machine }]) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'session'), 'data');
    const clear = () => forget({ participant }, { record, caller });
    assert.deepEqual(await Promise.all([clear(), clear()]), [{}, {}]);
    assert.deepEqual(calls.splice(0), [{ runtime: record.id, scope, participant }]);
    assert.equal(existsSync(directory), false);
  }
});

test('Pi rejects unauthorized forget calls and invalid participant paths before stopping', async t => {
  const coda = runtimeHost();
  await activate(coda);
  t.after(deactivate);
  const forget = coda.handlers.get('forget');
  const forbidden = { code: 'forbidden', effects: 'none' };
  for (const origin of [
    { role: 'client' }, { friend: {} }, { delegatedFriend: {} }, { local: true }, { plugin: 'other' },
    { plugin: 'coda', role: 'backend' }, { device: 'device' },
  ]) await assert.rejects(forget({ participant }, { record, caller: { machine, ...origin } }), forbidden);
  await assert.rejects(forget({ participant }, { ...request, record: { kind, id: 'other' } }), forbidden);
  for (const value of [undefined, '../' + participant, 'invalid', [participant]])
    await assert.rejects(forget({ participant: value }, request), { code: 'invalid_input', effects: 'none' });
});

test('网页入口地址写不下时激活失败，不留下回环监听', async t => {
  const state = mkdtempSync(join(tmpdir(), 'pi-web-entry-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, 'webchat-entry'));
  const listening = () => process.getActiveResourcesInfo().filter(name => name === 'TCPServerWrap').length;
  const before = listening();
  await assert.rejects(activate({ ...runtimeHost(), plugin: { state } }), { code: 'EISDIR' });
  await new Promise(setImmediate);
  assert.equal(listening(), before);
});

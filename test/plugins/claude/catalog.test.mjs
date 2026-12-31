// The models sessions list beside Claude Code's own (plugins/claude/agent/models.mjs, README「模型名单」): what a session,
// the lending catalog and an isolated session list, and the data the plugin comes with and the script that makes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { generate } from '../../../plugins/claude/scripts/generate-model-catalog.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { fixtureSdk } from './fixture-sdk.mjs';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const model = (id, name, family, efforts = EFFORTS) => ({ id, name, family, efforts });
// What the plugin comes with here, so that no new release of a model changes what these tests say.
const CATALOG = { claudeCodeVersion: '2.1.354', models: [
  model('claude-opus-5-6', 'Opus 5.6', 'opus'),
  model('claude-opus-5-5', 'Opus 5.5', 'opus'),
  model('claude-sonnet-5-6', 'Sonnet 5.6', 'sonnet'),
  model('claude-fable-5-2', 'Fable 5.2', 'fable'),
  model('claude-haiku-5-5', 'Haiku 5.5', 'haiku'),
  model('claude-fable-5-1', 'Fable 5.1', 'fable'),
  model('claude-haiku-4-5-20251001', 'Haiku 4.5', 'haiku', []),
  model('claude-opus-4-6', 'Opus 4.6', 'opus', ['low', 'medium', 'high', 'max']),
] };
// friend-runtime.mjs runs the SDK the test puts in `globalThis.claudeSdk`.
const shim = 'data:text/javascript,' + encodeURIComponent(['query', 'getSessionInfo', 'renameSession']
  .map(name => `export const ${name} = (...args) => globalThis.claudeSdk.${name}(...args);`).join('\n'));
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@anthropic-ai/claude-agent-sdk' && context.parentURL?.endsWith('/claude/friend-runtime.mjs')) return { url: shim, shortCircuit: true };
  if (specifier === './catalog.json' && context.parentURL?.endsWith('/claude/agent/models.mjs'))
    return { url: 'data:application/json,' + encodeURIComponent(JSON.stringify(CATALOG)), format: 'json', shortCircuit: true };
  return next(specifier, context);
} });
const { ClaudeSession } = await import('../../../plugins/claude/agent/session.mjs');
const { activate, deactivate, openIsolated } = await import('../../../plugins/claude/friend-runtime.mjs');

// What Claude Code lists to a login it has no list of its own for.
const row = (value, displayName, resolvedModel) => ({ value, displayName, resolvedModel, description: '', supportedEffortLevels: EFFORTS });
const LINEUP = [row('default', 'Default (recommended)', 'claude-opus-5-6'), row('opus', 'Opus', 'claude-opus-5-6'),
  row('fable', 'Fable', 'claude-fable-5-2'), row('sonnet', 'Sonnet', 'claude-sonnet-5-6'),
  row('sonnet[1m]', 'Sonnet (1M context)', 'claude-sonnet-5-6[1m]'), row('haiku', 'Haiku', 'claude-haiku-5-5')];
const GIVEN = ['claude-opus-5-6', 'claude-fable-5-2', 'claude-sonnet-5-6', 'claude-sonnet-5-6[1m]', 'claude-haiku-5-5'];
const OLDER = ['claude-opus-5-5', 'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-opus-4-6'];

// The fixture SDK as a login with that list and those settings; its queries in `started`.
function lineup({ rows = LINEUP, account = { apiProvider: 'firstParty' }, effective = {}, plan = () => {} } = {}) {
  const fixture = fixtureSdk(), started = [];
  return { ...fixture, started, query(input) {
    const query = fixture.query(input), settings = query.getSettings.bind(query);
    query.initializationResult = async () => ({ models: rows, commands: [], account });
    query.getSettings = async () => ({ ...await settings(), effective });
    plan(query);
    started.push(query);
    return query;
  } };
}
const pickers = query => (query.flags ?? []).flatMap(flags => flags.modelPicker ? [flags.modelPicker] : []);
async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'claude-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
// No session asks anyone for the catalog: `fetch` fails unless a test says what it answers.
const offline = async () => { throw new Error('offline'); };
// A session's environment, whatever this machine's own says.
const environment = (state, env) => ({ ...process.env, CODA_PLUGIN_STATE: state, ANTHROPIC_BASE_URL: undefined,
  CODA_AGENT_POLICY: undefined, CODA_PLUGIN_SETTINGS: undefined, CODA_MODEL_PROVIDERS: undefined, ...env });

// A session opened on `sdk`.
async function opened(t, { sdk = lineup(), env, answer = offline } = {}) {
  const state = await scratch(t);
  const fetch = t.mock.method(globalThis, 'fetch', answer);
  const session = new ClaudeSession({ sdk, env: environment(state, env), environment: value => ({ ...value }) });
  t.after(() => session.close());
  const result = await session.open({ cwd: state });
  const ids = session.models.map(model => model.id);
  return { state, session, sdk, fetch, ids, result, query: sdk.started[0],
    set: (configId, value) => session.configure(configId, value),
    prompt: text => session.prompt({ prompt: [{ type: 'text', text }] }) };
}

test('a default list is filled with the older models of its families, named with their versions, the default model unchanged', async t => {
  const c = await opened(t);
  assert.deepEqual(c.ids, [...GIVEN, ...OLDER]);
  assert.equal(c.session.current.model, 'claude-opus-5-6');
  assert.deepEqual(c.session.models.map(model => model.shortName),
    ['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Sonnet 5.6 [1m]', 'Haiku 5.5', 'Opus 5.5', 'Fable 5.1', 'Haiku 4.5', 'Opus 4.6']);
  assert.equal(c.session.models[0].name, 'Opus 5.6 (claude-opus-5-6)');
  assert.equal(c.session.models[3].name, 'Sonnet 5.6 (1M context) (claude-sonnet-5-6[1m])');
  assert.deepEqual(c.session.models.find(model => model.id === 'claude-haiku-4-5-20251001').efforts, []);
  assert.deepEqual(c.session.models.find(model => model.id === 'claude-opus-4-6').efforts, ['low', 'medium', 'high', 'max']);
  assert.deepEqual(c.result.configOptions.find(option => option.id === 'model').options.map(option => option.value), c.ids);
  const picker = { options: c.session.models.map(({ id, shortName }) => ({ model: id, label: shortName })) };
  assert.deepEqual(pickers(c.query), [picker]);
  assert.deepEqual(c.session.launch.settings, { crossSessionInbound: 'refuse', autoMemoryEnabled: false, autoDreamEnabled: false, modelPicker: picker });
  await c.set('model', 'claude-opus-4-6');
  assert.equal(c.query.model, 'claude-opus-4-6');
  assert.equal(c.fetch.mock.callCount(), 0);
});

test('a family the login does not list is not added', async t => {
  const c = await opened(t, { sdk: lineup({ rows: LINEUP.filter(({ value }) => value !== 'fable') }) });
  assert.deepEqual(c.ids, [...GIVEN, ...OLDER].filter(id => !id.includes('fable')));
});

test('a list with none of the catalog\'s models is left alone, nothing registered', async t => {
  const c = await opened(t, { sdk: lineup({ rows: [row('default', 'Default (recommended)', 'claude-next-1'), row('next', 'Next', 'claude-next-1')] }) });
  assert.deepEqual(c.ids, ['claude-next-1']);
  assert.deepEqual(pickers(c.query), []);
});

test('the account\'s own list, the user\'s or an administrator\'s, another provider and another API are left as they are', async t => {
  const account = [row('default', 'Default (recommended)', 'claude-opus-5-6'), row('claude-opus-5-6', 'Opus 5.6', 'claude-opus-5-6'),
    row('claude-opus-5-5', 'Opus 5.5', 'claude-opus-5-5')];
  const long = [row('default', 'Default (recommended)', 'claude-opus-5-6[1m]'), row('opus[1m]', 'Opus 5.6 (1M context)', 'claude-opus-5-6[1m]')];
  const cases = {
    'account list': { sdk: lineup({ rows: account }), ids: ['claude-opus-5-6', 'claude-opus-5-5'] },
    'account list, long context': { sdk: lineup({ rows: long }), ids: ['claude-opus-5-6[1m]'] },
    'modelPicker': { sdk: lineup({ effective: { modelPicker: { options: [{ model: 'opus' }] } } }) },
    'availableModels': { sdk: lineup({ effective: { availableModels: ['opus'] } }) },
    'availableModels, empty': { sdk: lineup({ effective: { availableModels: [] } }) },
    'a base URL in the settings': { sdk: lineup({ effective: { env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com' } } }) },
    'bedrock': { sdk: lineup({ account: { apiProvider: 'bedrock' } }) },
    'gateway': { sdk: lineup({ account: { apiProvider: 'gateway' } }) },
    'no provider told': { sdk: lineup({ account: {} }) },
  };
  for (const [name, { sdk, ids = GIVEN }] of Object.entries(cases)) await t.test(name, async t => {
    const c = await opened(t, { sdk });
    assert.deepEqual(c.ids, ids);
    assert.deepEqual(pickers(c.query), []);
    assert.equal(c.session.launch.settings.modelPicker, undefined);
  });
});

test('a default model labelled with a version makes the list the account\'s own, whatever the catalog calls it, or if it has none', async t => {
  for (const [name, id, label] of [['a label unlike the catalog\'s name', 'claude-opus-5-6', 'Claude Opus 5.6'],
    ['a model the catalog does not have', 'claude-opus-5-7', 'Opus 5.7']]) await t.test(name, async t => {
    const rows = [row('default', 'Default (recommended)', id), row(id, label, id), row('sonnet', 'Claude Sonnet 5.6', 'claude-sonnet-5-6')];
    const c = await opened(t, { sdk: lineup({ rows }) });
    assert.deepEqual(c.ids, [id, 'claude-sonnet-5-6']);
    assert.deepEqual(c.session.models.map(model => model.name), [`${label} (${id})`, 'Claude Sonnet 5.6 (claude-sonnet-5-6)']);
    assert.deepEqual(pickers(c.query), []);
    assert.equal(c.session.launch.settings.modelPicker, undefined);
  });
});

test('a default list on the long context is filled too: its 1M is no version', async t => {
  const rows = [row('default', 'Default (recommended)', 'claude-opus-5-6[1m]'), row('opus[1m]', 'Opus (1M context)', 'claude-opus-5-6[1m]')];
  const c = await opened(t, { sdk: lineup({ rows }) });
  assert.deepEqual(c.ids, ['claude-opus-5-6[1m]', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-4-6']);
  assert.equal(c.session.models[0].name, 'Opus 5.6 (1M context) (claude-opus-5-6[1m])');
});

test('an API other than Anthropic\'s is left alone; Anthropic\'s own address is none', async t => {
  for (const [url, ids] of [['http://127.0.0.1:4200', GIVEN], ['https://api.anthropic.com', [...GIVEN, ...OLDER]]]) await t.test(url, async t => {
    assert.deepEqual((await opened(t, { env: { ANTHROPIC_BASE_URL: url } })).ids, ids);
  });
});

test('a control request that fails while they are added fails the open', async t => {
  for (const method of ['getSettings', 'applyFlagSettings']) await t.test(method, async t => {
    const sdk = lineup({ plan(query) { query[method] = async () => { throw new Error('control request failed'); }; } });
    await assert.rejects(opened(t, { sdk }), /control request failed/);
  });
});

test('a later query of the session, for a service\'s model and back, starts with the models registered', async t => {
  const provided = { 'magpie/anthropic': { api: 'anthropic-messages', title: 'Magpie', url: 'http://127.0.0.1:3425' } };
  const c = await opened(t, { env: { CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': ['magpie/anthropic'] }), CODA_MODEL_PROVIDERS: JSON.stringify(provided) },
    answer: async () => Response.json({ data: [{ id: 'other' }] }) });
  assert.deepEqual(c.ids, [...GIVEN, ...OLDER, 'magpie/anthropic/other']);
  const { modelPicker } = c.session.launch.settings;
  assert.deepEqual(modelPicker.options.map(option => option.model), [...GIVEN, ...OLDER]);
  await c.set('model', 'magpie/anthropic/other');
  await c.prompt('hello');
  await c.set('model', 'claude-opus-4-6');
  await c.prompt('hello');
  assert.equal(c.sdk.started.length, 3);
  for (const query of c.sdk.started.slice(1)) {
    assert.deepEqual(query.options.settings.modelPicker, modelPicker);
    assert.equal(query.options.settings.crossSessionInbound, 'refuse');
  }
  assert.equal(c.sdk.started[2].options.model, 'claude-opus-4-6');
});

test('a packaged session lists them too, its Claude without Coda\'s variables', async t => {
  const c = await opened(t, { env: { CODA_AGENT_POLICY: 'packaged', CODA_THREAD_ID: 'catalog-test' } });
  assert.deepEqual(c.ids, [...GIVEN, ...OLDER]);
  assert.equal(c.session.launch.env.CODA_PLUGIN_STATE, undefined);
});

// A session opened as the isolated entry opens one: what it lists, and its requests.
async function borrowing(t, state) {
  const directory = await scratch(t), stop = new AbortController();
  const native = await openIsolated({ directory, signal: stop.signal, stop,
    forward: async ({ body }) => ({ status: 200, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body ?? '{}').id, result: {} }) }) }, state);
  t.after(async () => { stop.abort(); await native.done; });
  const answers = (async function* () { for await (const message of native.output) { native.emitted(message); yield message; } })();
  let next = 0;
  const request = async (method, params) => {
    const id = ++next;
    await native.send({ jsonrpc: '2.0', id, method, params });
    for (;;) { const { value } = await answers.next(); if (value.id === id && !value.method) return value; }
  };
  const { sessionId, configOptions } = (await request('session/new', { cwd: directory, _meta: { coda: { friendMcpNames: [] } } })).result;
  return { request, sessionId, ids: configOptions.find(option => option.id === 'model').options.map(option => option.value) };
}

test('the lending catalog and the isolated session list the same models, and a woken query keeps them', async t => {
  const state = await scratch(t);
  t.mock.method(globalThis, 'fetch', offline);
  t.mock.property(process, 'env', environment(state, { HOME: state, CLAUDE_CONFIG_DIR: join(state, '.claude') }));
  const sdk = lineup();
  globalThis.claudeSdk = sdk;

  const host = createMockCoda({ plugin: { id: 'claude', state },
    records: [{ kind: 'coda/agent@1', id: '00000000-0000-4000-8000-000000000001', owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'claude', agent: 'claude-sdk' } }] });
  t.after(async () => { await deactivate(); await host.close(); });
  await activate(host.coda);
  let published;
  for (let i = 0; !published?.models.length; i++) {
    assert.ok(i < 1000, '出借目录没有发布');
    await delay(5);
    published = (await host.coda.list('coda/agent-runtime@1'))[0]?.spec;
  }
  assert.deepEqual(published.models.map(model => model.id), [...GIVEN, ...OLDER]);
  assert.equal(published.defaultModel, 'claude-opus-5-6');
  // The borrower has no other name to show in the compact places: the one published is the one this machine's own sessions show.
  assert.deepEqual(published.models.map(model => model.name),
    ['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Sonnet 5.6 [1m]', 'Haiku 5.5', 'Opus 5.5', 'Fable 5.1', 'Haiku 4.5', 'Opus 4.6']);

  const { request, sessionId, ids } = await borrowing(t, state);
  assert.deepEqual(ids, published.models.map(model => model.id));
  await request('session/set_config_option', { sessionId, configId: 'model', value: 'claude-opus-4-6' });
  const say = text => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  const first = sdk.started.at(-1), before = sdk.started.length;
  await say('one');
  // Its Claude Code exits between turns: the next is another query.
  first.close();
  await say('two');
  assert.equal(sdk.started.length, before + 1);
  const woken = sdk.started.at(-1);
  assert.deepEqual(woken.options.settings.modelPicker.options.map(option => option.model), published.models.map(model => model.id));
  assert.equal(woken.model, 'claude-opus-4-6');
});

const plugin = async path => JSON.parse(await readFile(new URL(`../../../plugins/claude/${path}`, import.meta.url), 'utf8'));

test('the catalog the plugin comes with is made for the Claude Code of the locked SDK', async () => {
  const sdk = await plugin('node_modules/@anthropic-ai/claude-agent-sdk/package.json');
  const locked = (await plugin('package-lock.json')).packages['node_modules/@anthropic-ai/claude-agent-sdk'].version;
  assert.equal(sdk.version, locked, '装着的 Claude SDK 与锁定的不一致：先在 plugins/claude 里 npm ci');
  const made = await plugin('agent/catalog.json');
  assert.equal(made.claudeCodeVersion, sdk.claudeCodeVersion,
    '型号名单是给另一版 Claude Code 生成的：跑 node plugins/claude/scripts/generate-model-catalog.mjs');
  assert.ok(made.models.length);
  for (const { id, name, family, efforts } of made.models) assert.ok(/^claude-[a-z0-9-]+$/.test(id) && name && family && Array.isArray(efforts), id);
});

// The public catalog's answer, as the script reads it.
const entry = (id, name, family, extra = {}) => ({ id, name, offered_on: ['first_party', 'bedrock'],
  runtime: { family, effort_levels: EFFORTS }, ...extra });
const published = models => async () => Response.json({ surfaces: { cc: { model_selector_config: [{ models }] } } });

test('the script writes the first-party models the locked Claude Code can run', async t => {
  const path = join(await scratch(t), 'catalog.json');
  await generate({ claudeCodeVersion: '2.1.354', path, fetcher: published([
    entry('claude-opus-5-6', 'Opus 5.6', 'opus', { min_claude_code_version: '2.1.354' }),
    entry('claude-haiku-4-5', 'Haiku 4.5', 'haiku', { runtime: { family: 'haiku' } }),
    entry('claude-opus-9', 'Opus 9', 'opus', { min_claude_code_version: '2.1.1000' }),
    entry('claude-opus-4-0', 'Opus 4.0', 'opus', { disabled: true }),
    entry('claude-opus-4-1', 'Opus 4.1', 'opus', { offered_on: ['bedrock'] }),
    entry('claude-bad id', 'Bad', 'opus'),
    entry('claude-nameless', '', 'opus'),
  ]) });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { claudeCodeVersion: '2.1.354',
    models: [model('claude-opus-5-6', 'Opus 5.6', 'opus'), model('claude-haiku-4-5', 'Haiku 4.5', 'haiku', [])] });
});

test('the script writes nothing when the catalog cannot be had or read', async t => {
  const path = join(await scratch(t), 'catalog.json');
  await writeFile(path, 'kept');
  for (const fetcher of [offline, async () => new Response('', { status: 503 }), async () => new Response('<html>'),
    published([]), published([entry('claude-opus-4-1', 'Opus 4.1', 'opus', { offered_on: ['bedrock'] })])])
    await assert.rejects(generate({ claudeCodeVersion: '2.1.354', path, fetcher }));
  assert.equal(await readFile(path, 'utf8'), 'kept');
});

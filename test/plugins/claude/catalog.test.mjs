// The public model catalog (plugins/claude/agent/catalog.mjs, README「模型名单」): what is asked and kept of it, and what a
// session, the lending catalog and an isolated session list with it. `fetch` is the test's own in every one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { publicCatalog } from '../../../plugins/claude/agent/catalog.mjs';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { fixtureSdk } from './fixture-sdk.mjs';

// friend-runtime.mjs runs the SDK the test puts in `globalThis.claudeSdk`.
const shim = 'data:text/javascript,' + encodeURIComponent(['query', 'getSessionInfo', 'renameSession']
  .map(name => `export const ${name} = (...args) => globalThis.claudeSdk.${name}(...args);`).join('\n'));
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@anthropic-ai/claude-agent-sdk' && context.parentURL?.endsWith('/claude/friend-runtime.mjs')) return { url: shim, shortCircuit: true };
  return next(specifier, context);
} });
const { activate, deactivate, openIsolated } = await import('../../../plugins/claude/friend-runtime.mjs');

const ADDRESS = 'https://downloads.claude.ai/model-catalog/v1/catalog.json';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const entry = (id, name, family, extra = {}) => ({ id, name, section: 'main', offered_on: ['first_party', 'bedrock'],
  runtime: { family, effort_levels: EFFORTS }, ...extra });
const body = models => ({ surfaces: { cc: { model_selector_config: [{ id: 'default', models }] } } });
const PUBLISHED = body([
  entry('claude-opus-5-6', 'Opus 5.6', 'opus'),
  entry('claude-opus-5-5', 'Opus 5.5', 'opus', { min_claude_code_version: '2.1.280' }),
  entry('claude-sonnet-5-6', 'Sonnet 5.6', 'sonnet'),
  entry('claude-fable-5-2', 'Fable 5.2', 'fable'),
  entry('claude-haiku-5-5', 'Haiku 5.5', 'haiku'),
  entry('claude-fable-5-1', 'Fable 5.1', 'fable'),
  entry('claude-haiku-4-5-20251001', 'Haiku 4.5', 'haiku', { runtime: { family: 'haiku' } }),
  entry('claude-opus-4-6', 'Opus 4.6', 'opus', { runtime: { family: 'opus', effort_levels: ['low', 'medium', 'high', 'max'] } }),
  entry('claude-opus-9', 'Opus 9', 'opus', { min_claude_code_version: '9.9.9' }),
  entry('claude-opus-4-0', 'Opus 4.0', 'opus', { disabled: true }),
  entry('claude-opus-4-1-20250805', 'Opus 4.1', 'opus', { offered_on: ['bedrock'] }),
  entry('claude-bad id', 'Bad', 'opus'),
  entry('claude-nameless', '', 'opus'),
]);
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
const store = state => join(state, 'model-catalog.json');
const kept = async state => JSON.parse(await readFile(store(state), 'utf8'));
// A catalog kept and still fresh: nothing is asked.
async function keep(state, published = PUBLISHED) {
  const models = await publicCatalog(undefined, { fetcher: async () => Response.json(published) });
  await writeFile(store(state), JSON.stringify({ next: Date.now() + 3600_000, models }));
}
const answering = published => async () => Response.json(published);
const offline = async () => { throw new Error('offline'); };
// The environment of a session that may ask for the catalog, whatever this machine's own says.
const environment = (state, env) => ({ ...process.env, CODA_PLUGIN_STATE: state, CLAUDE_CODE_MODEL_CATALOG: undefined,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined, ANTHROPIC_BASE_URL: undefined, CODA_AGENT_POLICY: undefined,
  CODA_PLUGIN_SETTINGS: undefined, CODA_MODEL_PROVIDERS: undefined, ...env });

// A session opened on `sdk`, its catalog kept in its state directory unless `answer` says what `fetch` answers; `stored`: what
// is kept as fresh in its place.
async function opened(t, { sdk = lineup(), env, answer, seed = !answer, stored } = {}) {
  const state = await scratch(t);
  const fetch = t.mock.method(globalThis, 'fetch', answer ?? offline);
  if (stored) await writeFile(store(state), JSON.stringify({ next: Date.now() + 3600_000, models: stored }));
  else if (seed) await keep(state);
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
  assert.deepEqual(c.session.launch.settings, { crossSessionInbound: 'refuse', modelPicker: picker });
  await c.set('model', 'claude-opus-4-6');
  assert.equal(c.query.model, 'claude-opus-4-6');
  assert.equal(c.fetch.mock.callCount(), 0);
});

test('a family the login does not list is not added', async t => {
  const c = await opened(t, { sdk: lineup({ rows: LINEUP.filter(({ value }) => value !== 'fable') }) });
  assert.deepEqual(c.ids, [...GIVEN, ...OLDER].filter(id => !id.includes('fable')));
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
    'the catalog off in the settings': { sdk: lineup({ effective: { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } } }) },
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

test('a kept catalog that is not whole is none: the session opens with Claude Code\'s list, and it is asked again', async t => {
  const untouched = async stored => {
    const c = await opened(t, { stored });
    assert.equal(c.session.phase, 'running');
    assert.deepEqual(c.ids, GIVEN);
    assert.deepEqual(c.session.models.map(model => model.shortName), ['Opus', 'Fable', 'Sonnet', 'Sonnet [1m]', 'Haiku']);
    assert.deepEqual(pickers(c.query), []);
    return c;
  };
  for (const stored of [[null], [1, {}], [{ id: 'claude-opus-5-5' }],
    [{ id: 'claude-opus-5-6', family: 'opus' }, { id: 'claude-opus-5-5', family: 'opus' }]]) await t.test(JSON.stringify(stored), async () => {
    assert.equal((await untouched(stored)).fetch.mock.callCount(), 1);
  });
  await t.test('had again', async t => {
    const c = await opened(t, { stored: [null], answer: answering(PUBLISHED) });
    assert.deepEqual(c.ids, [...GIVEN, ...OLDER]);
  });
  await t.test('whole in shape, and still not readable', async () => {
    await untouched([{ id: 'claude-opus-5-6', name: 'Opus 5.6', family: 'opus', efforts: [], minVersion: 5 }]);
  });
});

test('nothing is asked, and nothing added, where the environment says so', async t => {
  for (const env of [{ CLAUDE_CODE_MODEL_CATALOG: 'off' }, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: 'true' }, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4200' }]) {
    await t.test(JSON.stringify(env), async t => {
      const c = await opened(t, { env, answer: answering(PUBLISHED) });
      assert.deepEqual(c.ids, GIVEN);
      assert.equal(c.fetch.mock.callCount(), 0);
    });
  }
  await t.test('Anthropic\'s own address is no other API', async t => {
    const c = await opened(t, { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, answer: answering(PUBLISHED) });
    assert.deepEqual(c.ids, [...GIVEN, ...OLDER]);
  });
});

test('a catalog that cannot be had, or cannot be read, or cannot be registered leaves Claude Code\'s list, and the session opens', async t => {
  const answers = { offline, 'a refusal': async () => new Response('', { status: 503 }), 'not JSON': async () => new Response('<html>'),
    'another shape': answering({ models: [] }), 'no first-party model': answering(body([entry('claude-opus-4-1', 'Opus 4.1', 'opus', { offered_on: ['bedrock'] })])) };
  for (const [name, answer] of Object.entries(answers)) await t.test(name, async t => {
    const c = await opened(t, { answer });
    assert.deepEqual(c.ids, GIVEN);
    assert.equal(c.session.phase, 'running');
    assert.deepEqual(pickers(c.query), []);
  });
  for (const method of ['getSettings', 'applyFlagSettings']) await t.test(`${method} fails`, async t => {
    const c = await opened(t, { sdk: lineup({ plan(query) {
      const real = query[method].bind(query);
      let failed = false;
      query[method] = async (...args) => { if (!failed) { failed = true; throw new Error('control request failed'); } return real(...args); };
    } }) });
    assert.deepEqual(c.ids, GIVEN);
    assert.equal(c.session.phase, 'running');
    assert.equal(c.session.launch.settings.modelPicker, undefined);
  });
});

test('a later query of the session, for a service\'s model and back, starts with the models registered', async t => {
  const provided = { 'magpie/anthropic': { api: 'anthropic-messages', title: 'Magpie', url: 'http://127.0.0.1:3425' } };
  const c = await opened(t, { env: { CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': ['magpie/anthropic'] }), CODA_MODEL_PROVIDERS: JSON.stringify(provided) },
    answer: async url => url === ADDRESS ? Response.json(PUBLISHED) : Response.json({ data: [{ id: 'other' }] }) });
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
  const native = await openIsolated({ directory, signal: stop.signal, stop, idle: () => true,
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
  await keep(state);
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

  const { request, sessionId, ids } = await borrowing(t, state);
  assert.deepEqual(ids, published.models.map(model => model.id));
  await request('session/set_config_option', { sessionId, configId: 'model', value: 'claude-opus-4-6' });
  const say = text => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  const first = sdk.started.at(-1), before = sdk.started.length;
  await say('one');
  // Parked between turns: the next is another query.
  for (let i = 0; !first.closed; i++) { assert.ok(i < 1000, '会话没有在轮间休眠'); await delay(5); }
  await say('two');
  assert.equal(sdk.started.length, before + 1);
  const woken = sdk.started.at(-1);
  assert.deepEqual(woken.options.settings.modelPicker.options.map(option => option.model), published.models.map(model => model.id));
  assert.equal(woken.model, 'claude-opus-4-6');
});

test('the catalog is asked without anything of the user\'s, kept six hours, then answered as kept while asked behind', async t => {
  const state = await scratch(t), asked = [];
  let time = 1000, published = body([entry('claude-opus-5-6', 'Opus 5.6', 'opus')]);
  const fetcher = async (url, options) => { asked.push([url, Object.keys(options)]); return Response.json(published); };
  const ids = async options => (await publicCatalog(state, { fetcher, now: () => time, ...options })).map(model => model.id);
  assert.deepEqual(await ids(), ['claude-opus-5-6']);
  assert.deepEqual(asked, [[ADDRESS, ['signal']]]);
  assert.equal((await kept(state)).next, 1000 + 6 * 3600_000);
  time += 6 * 3600_000 - 1;
  assert.deepEqual(await ids(), ['claude-opus-5-6']);
  assert.equal(asked.length, 1);
  time += 1;
  published = body([entry('claude-opus-5-5', 'Opus 5.5', 'opus')]);
  const behind = Promise.withResolvers();
  assert.deepEqual(await ids({ fetcher: () => behind.promise }), ['claude-opus-5-6'], 'not waited for');
  behind.resolve(Response.json(published));
  for (let i = 0; (await kept(state)).models[0].id !== 'claude-opus-5-5'; i++) { assert.ok(i < 1000); await delay(5); }
  assert.deepEqual(await ids(), ['claude-opus-5-5']);
});

test('a failure keeps what was had and is not tried again for ten minutes, with nothing had too', async t => {
  for (const had of [[], ['claude-opus-5-6']]) await t.test(had.length ? 'a catalog had' : 'none had', async t => {
    const state = await scratch(t);
    let time = 0, asked = 0;
    const failing = async () => { asked++; throw new Error('offline'); };
    const ids = async () => (await publicCatalog(state, { fetcher: failing, now: () => time })).map(model => model.id);
    if (had.length) {
      await publicCatalog(state, { fetcher: answering(body([entry(had[0], 'Opus 5.6', 'opus')])), now: () => time });
      time += 6 * 3600_000;
    }
    assert.deepEqual(await ids(), had);
    for (let i = 0; (await kept(state).catch(() => ({ next: 0 }))).next !== time + 600_000; i++) { assert.ok(i < 1000); await delay(5); }
    time += 599_999;
    assert.deepEqual(await ids(), had);
    assert.equal(asked, 1);
    time += 1;
    assert.deepEqual(await ids(), had);
    assert.equal(asked, 2);
  });
});

test('a first asking is waited for no longer than given, and there is no state directory to need', async t => {
  const state = await scratch(t), answer = Promise.withResolvers();
  assert.deepEqual(await publicCatalog(state, { fetcher: () => answer.promise, wait: 20 }), []);
  answer.resolve(Response.json(PUBLISHED));
  for (let i = 0; !(await kept(state).catch(() => null))?.models.length; i++) { assert.ok(i < 1000); await delay(5); }
  const models = await publicCatalog(undefined, { fetcher: answering(PUBLISHED) });
  assert.deepEqual(models.map(model => model.id), ['claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-fable-5-2',
    'claude-haiku-5-5', 'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-opus-4-6', 'claude-opus-9']);
});

// Claude's plugin lending on a clock of the test's own, its catalog `PUBLISHED` kept for an hour (or `stored: false`: none),
// `fetch` answering what `catalog.answer` does. The login is ready, so that the runtime's own retries are over.
const NATIVE = { kind: 'coda/agent@1', id: '00000000-0000-4000-8000-000000000001', owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'claude', agent: 'claude-sdk' } };
const HOUR = 3600_000;
const UPDATED = body([...PUBLISHED.surfaces.cc.model_selector_config[0].models.filter(({ id }) => id !== 'claude-opus-4-6'),
  entry('claude-opus-4-9', 'Opus 4.9', 'opus')]);
const UPDATED_IDS = [...GIVEN, ...OLDER.filter(id => id !== 'claude-opus-4-6'), 'claude-opus-4-9'];
async function until(condition, what) {
  const from = performance.now();
  while (!await condition()) { assert.ok(performance.now() - from < 5000, what); await setImmediate(); }
}
const settled = async () => { for (let i = 0; i < 50; i++) await setImmediate(); };
async function lender(t, { stored = true, env, answer = answering(PUBLISHED), effective, plan } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  // The delays the lending runtime waits to probe again.
  const retries = [], timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => {
    if (run.name === 'probeCatalog') retries.push(ms);
    return timeout(run, ms, ...args);
  });
  const state = await scratch(t), catalog = { answer };
  const fetch = t.mock.method(globalThis, 'fetch', (...args) => catalog.answer(...args));
  if (stored) await keep(state);
  t.mock.property(process, 'env', environment(state, { HOME: state, CLAUDE_CONFIG_DIR: join(state, '.claude'), ...env }));
  const sdk = globalThis.claudeSdk = lineup({ account: { apiProvider: 'firstParty', email: 'lender@example.com' }, effective, plan });
  const host = createMockCoda({ plugin: { id: 'claude', state }, records: [NATIVE] });
  const lent = { state, catalog, fetch, sdk, retries, puts: [], held: undefined, spec: undefined,
    ids: () => lent.spec?.models.map(model => model.id) ?? [],
    lists: (ids, what = '出借目录没有按新目录重新发布') => until(() => lent.ids().join() === ids.join(), what),
    // The `count`th query has started, and the probe it is of has ended: its scratch directory is gone.
    async probed(count) {
      await until(() => sdk.started.length === count, '没有重新探测');
      await until(async () => !(await readdir(state)).some(name => name.startsWith('model-catalog-')), '探测没有结束');
      await settled();
    },
    // As another process that asked leaves it.
    async refreshed(published, fresh = 6 * HOUR) {
      const models = await publicCatalog(undefined, { fetcher: answering(published) });
      await writeFile(store(state), JSON.stringify({ next: Date.now() + fresh, models }));
    } };
  t.after(async () => { lent.held?.resolve(); await deactivate(); await host.close(); });
  await activate({ ...host.coda, async put(ref, record) {
    if (ref.kind === 'coda/agent-runtime@1') {
      lent.puts.push(structuredClone(record.spec));
      await lent.held?.promise;
    }
    const result = await host.coda.put(ref, record);
    if (ref.kind === 'coda/agent-runtime@1') lent.spec = record.spec;
    return result;
  } });
  await until(() => lent.spec?.readiness.catalog.state === 'ready', '出借目录没有发布');
  await settled();
  return lent;
}

test('once the kept catalog is due, the lending catalog is published anew as the catalog now is, as sessions then list it', async t => {
  const lent = await lender(t);
  assert.deepEqual(lent.ids(), [...GIVEN, ...OLDER]);
  lent.catalog.answer = answering(UPDATED);
  t.mock.timers.tick(HOUR);
  await lent.lists(UPDATED_IDS);
  assert.deepEqual((await borrowing(t, lent.state)).ids, lent.ids());
});

test('due with the same models, nothing is probed or published again', async t => {
  const lent = await lender(t), probes = lent.sdk.started.length, puts = lent.puts.length;
  t.mock.timers.tick(HOUR);
  await until(async () => (await kept(lent.state)).next === Date.now() + 6 * HOUR, '没有重新取');
  await settled();
  assert.deepEqual([lent.fetch.mock.callCount(), lent.sdk.started.length, lent.puts.length], [1, probes, puts]);
});

test('what another process has had since is published with no request', async t => {
  const lent = await lender(t);
  await lent.refreshed(UPDATED);
  t.mock.timers.tick(HOUR);
  await lent.lists(UPDATED_IDS);
  assert.equal(lent.fetch.mock.callCount(), 0);
});

test('a failed asking leaves what was published, and is tried again ten minutes on', async t => {
  const lent = await lender(t, { answer: offline }), probes = lent.sdk.started.length, puts = lent.puts.length, spec = structuredClone(lent.spec);
  const asked = async count => {
    await until(() => lent.fetch.mock.callCount() === count, '没有去取');
    await settled();
    assert.deepEqual([lent.fetch.mock.callCount(), lent.sdk.started.length, lent.puts.length], [count, probes, puts]);
    assert.deepEqual(lent.spec, spec);
  };
  t.mock.timers.tick(HOUR);
  await asked(1);
  t.mock.timers.tick(600_000 - 1);
  await asked(1);
  t.mock.timers.tick(1);
  await asked(2);
  lent.catalog.answer = answering(UPDATED);
  t.mock.timers.tick(600_000);
  await lent.lists(UPDATED_IDS);
});

test('a change that comes while a probe goes is probed for after it', async t => {
  const lent = await lender(t);
  await lent.refreshed(UPDATED);
  const puts = lent.puts.length;
  lent.held = Promise.withResolvers();
  t.mock.timers.tick(HOUR);
  await until(() => lent.puts.length > puts, '没有开始发布');
  await settled();
  // The catalog moves on while that publication is under way.
  lent.catalog.answer = answering(PUBLISHED);
  t.mock.timers.tick(6 * HOUR);
  await until(async () => lent.fetch.mock.callCount() === 1 && (await kept(lent.state)).next === Date.now() + 6 * HOUR, '没有重新取');
  await settled();
  lent.held.resolve();
  lent.held = undefined;
  await until(() => lent.puts.length === puts + 2, '进行中到来的变化丢了');
  await lent.lists([...GIVEN, ...OLDER]);
});

test('a first publication that could not wait for the catalog is made again once it is had', async t => {
  const answered = Promise.withResolvers();
  const slow = async () => { await answered.promise; return Response.json(PUBLISHED); };
  const starting = lender(t, { stored: false, answer: slow });
  await until(() => globalThis.fetch.mock?.callCount() > 0, '没有去取');
  await settled();
  t.mock.timers.tick(3000);
  const lent = await starting;
  assert.deepEqual(lent.ids(), GIVEN);
  answered.resolve();
  await lent.lists([...GIVEN, ...OLDER], '取到目录后没有补发');
});

test('stopped, it asks and publishes no more, a request under way given up with nothing kept of it', async t => {
  let signal;
  const lent = await lender(t, { answer: (url, options) => new Promise((resolve, reject) => {
    signal = options.signal;
    signal.addEventListener('abort', () => reject(signal.reason));
  }) });
  const before = await readFile(store(lent.state), 'utf8'), puts = lent.puts.length, probes = lent.sdk.started.length;
  t.mock.timers.tick(HOUR);
  await until(() => signal, '没有去取');
  await deactivate();
  assert.equal(signal.aborted, true);
  t.mock.timers.tick(24 * HOUR);
  await settled();
  assert.deepEqual([lent.fetch.mock.callCount(), lent.sdk.started.length, lent.puts.length], [1, probes, puts]);
  assert.equal(await readFile(store(lent.state), 'utf8'), before);
});

test('with the catalog off, the lending catalog follows nothing', async t => {
  const lent = await lender(t, { env: { CLAUDE_CODE_MODEL_CATALOG: 'off' } });
  assert.deepEqual(lent.ids(), GIVEN);
  t.mock.timers.tick(24 * HOUR);
  await settled();
  assert.equal(lent.fetch.mock.callCount(), 0);
});

test('a probe that could not add the catalog\'s models publishes Claude Code\'s list, still ready, and is made again until it can', async t => {
  let failures = 0;
  const lent = await lender(t, { plan(query) {
    const apply = query.applyFlagSettings.bind(query);
    query.applyFlagSettings = async settings => {
      if (failures) { failures--; throw new Error('control request failed'); }
      return apply(settings);
    };
  } });
  const probes = lent.sdk.started.length;
  lent.catalog.answer = answering(UPDATED);
  failures = 2;
  t.mock.timers.tick(HOUR);
  await lent.probed(probes + 1);
  assert.deepEqual([lent.ids(), lent.spec.readiness.catalog.state], [GIVEN, 'ready']);
  // The runtime's own delays, each longer than the last.
  for (const [count, wait] of [[2, 30_000], [3, 60_000]]) {
    t.mock.timers.tick(wait - 1);
    await settled();
    assert.equal(lent.sdk.started.length, probes + count - 1);
    t.mock.timers.tick(1);
    await lent.probed(probes + count);
  }
  assert.deepEqual([lent.ids(), lent.retries], [UPDATED_IDS, [30_000, 60_000]]);
  assert.deepEqual((await borrowing(t, lent.state)).ids, lent.ids());
});

test('where Claude Code\'s list is kept on purpose, no probe is made again', async t => {
  const lent = await lender(t, { effective: { availableModels: ['opus'] } });
  assert.deepEqual(lent.ids(), GIVEN);
  await lent.refreshed(UPDATED);
  const probes = lent.sdk.started.length;
  t.mock.timers.tick(HOUR);
  await lent.probed(probes + 1);
  assert.deepEqual(lent.retries, []);
});

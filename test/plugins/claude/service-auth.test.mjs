// What a session on a model service sends the service and the window it runs with, by the real Claude Code (the plugin's
// locked SDK) against a local server: the service's token alone, none of the machine's credentials, wherever the machine
// keeps them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { resolveFrom } from '../plugin.mjs';

const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);

// An Anthropic API under `/service` (the model service) and `/native` (where the machine's own Claude goes): it lists one model
// and answers every message with a word, counted as `usage` says at its start and its end, noting what each request carried.
async function anthropic(t, usage = [{ input_tokens: 1, output_tokens: 1 }, { output_tokens: 1 }]) {
  const asked = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = body ? JSON.parse(body) : null;
    asked.push({ path: request.url, authorization: request.headers.authorization, apiKey: request.headers['x-api-key'], secret: request.headers['x-secret'],
      billing: payload?.system?.find(block => block.text?.startsWith('x-anthropic-billing-header:'))?.text });
    if (request.url.startsWith('/service/models')) return response.end(JSON.stringify({ data: [{ id: 'fake/alpha', context_length: 131072 }] }));
    if (!/^\/\w+\/v1\/messages/.test(request.url) || request.url.includes('count_tokens')) return response.end('{}');
    const { model } = JSON.parse(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: usage[0] } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'pong' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: usage[1] });
    event('message_stop', {});
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { asked, at: `http://127.0.0.1:${server.address().port}` };
}

// A session opened on the service at `at`, its model chosen, on a machine with these settings and, over its own, this environment.
async function onService(t, at, settings, env) {
  const root = await mkdtemp(join(tmpdir(), 'coda-claude-service-auth-'));
  const config = join(root, 'config'), cwd = join(root, 'cwd');
  await mkdir(config); await mkdir(cwd);
  await writeFile(join(config, 'settings.json'), JSON.stringify(settings));
  const session = new ClaudeSession({ sdk, env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    ...env,
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': ['magpie/anthropic'] }),
    CODA_MODEL_PROVIDERS: JSON.stringify({ 'magpie/anthropic': { plugin: 'magpie', title: 'Magpie · Anthropic', api: 'anthropic-messages', url: `${at}/service` } }) } });
  t.after(() => session.close());
  // Hooks run in this order, and one that throws drops the rest: Claude Code goes first, and may still write for a moment.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await session.open({ cwd, mcpServers: [] });
  await session.configure('model', 'magpie/anthropic/fake/alpha');
  return session;
}

test('the real Claude Code identifies as Coda and sends the service only its own credentials', { timeout: 120_000 }, async t => {
  const { asked, at } = await anthropic(t);
  // The machine's settings: a key of its own, and a helper that gives another.
  const session = await onService(t, at, { env: { ANTHROPIC_API_KEY: 'sk-ant-api03-settings' }, apiKeyHelper: 'echo sk-ant-api03-helper' }, {
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
    // The machine's environment: its own way to the API, with a key, an OAuth token and a header of its own.
    ANTHROPIC_BASE_URL: `${at}/native`, ANTHROPIC_API_KEY: 'sk-ant-api03-process', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-process', ANTHROPIC_CUSTOM_HEADERS: 'X-Secret: process' });
  const { usage, ...ended } = await session.prompt({ prompt: [{ type: 'text', text: 'hi' }] });
  assert.deepEqual(ended, { stopReason: 'end_turn' });
  // The SDK names the service's model (a name Claude Code was asked for, which it may call canonical): no model that ran, and one model
  // is no breakdown. This address is not of Coda's injected shape, so no service either: the model asked is the session's as Coda has it.
  assert.deepEqual([usage.breakdown, usage.service, usage.asked], [undefined, undefined, 'magpie/anthropic/fake/alpha']);
  assert.ok(usage.totalTokens > 0, 'what the turn used is told at the top level');
  const sent = asked.filter(request => request.path.startsWith('/service/v1/messages'));
  assert.ok(sent.length, JSON.stringify(asked));
  for (const request of sent) {
    assert.deepEqual([request.authorization, request.apiKey, request.secret], ['Bearer none', undefined, undefined], request.path);
    assert.match(request.billing ?? '', /\bcc_entrypoint=coda(?:;|\s|$)/);
  }
});

test('the real Claude Code runs with the window the service reports, under one the user set in the environment, under one in their settings', { timeout: 120_000 }, async t => {
  const { at } = await anthropic(t);
  const set = value => value ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: value } : {};
  for (const [inSettings, inEnvironment, window] of [[undefined, undefined, 131072], [undefined, '64000', 64000], ['96000', undefined, 96000], ['96000', '64000', 96000]]) {
    const session = await onService(t, at, { env: set(inSettings) }, set(inEnvironment));
    let size;
    session.notify = (method, params) => { if (params.update?.sessionUpdate === 'usage_update') size = params.update.size; };
    await session.prompt({ prompt: [{ type: 'text', text: 'hi' }] });
    assert.equal(size, window, `settings ${inSettings}, environment ${inEnvironment}`);
  }
});

test('the real Claude Code on a service that counts a response only at its end: each turn tells that count and the window', { timeout: 120_000 }, async t => {
  const { at } = await anthropic(t, [{ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
    { input_tokens: 230, cache_read_input_tokens: 33024, cache_creation_input_tokens: 0, output_tokens: 2 }]);
  const session = await onService(t, at, {}, {}), told = [];
  session.notify = (method, params) => { const u = params.update; if (u?.sessionUpdate === 'usage_update') told.push([u.used, u.size]); };
  for (const said of ['hi', 'again']) await session.prompt({ prompt: [{ type: 'text', text: said }] });
  assert.deepEqual(told, [[33254, 131072], [33254, 131072]]);
});

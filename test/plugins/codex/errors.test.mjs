import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentValueProblem } from '@coda-console/protocol/agent';
import { AgentProcess } from '../../helpers/agent.mjs';
import { pluginDir, resolveFrom } from '../plugin.mjs';
import { CodexLoginError, explainCodexError, codexFailureData, failedWithUsage, reportedCodexFailures } from '../../../plugins/codex/agent/errors.mjs';
import { codexUsage } from '../../../plugins/codex/agent/usage.mjs';
import { SignInAgain } from '../../../plugins/codex/lib/errors.mjs';

const fixture = fileURLToPath(new URL('./app-server-fixture.mjs', import.meta.url));
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;

test('startIsolatedAcp reports a refresh rejection once and preserves the next generic authentication error', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-lend-'));
  const entry = new URL('../../../plugins/codex/agent/sealed-entry.mjs', import.meta.url);
  const server = `
    import { createInterface } from 'node:readline';
    process.send({});
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id == null) continue;
      const result = method === 'account/read' ? { account: null, requiresOpenaiAuth: true } : {};
      console.log(JSON.stringify({ id, result }));
    }`;
  const script = `
    import { startIsolatedAcp } from '${entry}';
    const launch = { command: process.execPath, args: ['--input-type=module', '-e', ${JSON.stringify(server)}],
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'] };
    await startIsolatedAcp({ root: process.cwd(), workspace: '/workspace/view/ws', mounted: true, launch,
      lend: { refreshError: new Error('服务端拒绝刷新（refresh_token_invalidated），请在出借机重新登录') } });`;
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} --input-type=module -e ${quote(script)}`,
    cwd: root, env: { HOME: root, CODEX_HOME: root } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
  const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined);
  for (const message of ['服务端拒绝刷新（refresh_token_invalidated），请在出借机重新登录', '出借的 Codex 认证失败：Authentication required']) {
    const { error } = await request('session/new', { cwd: root, mcpServers: [] });
    assert.equal(error.code, -32603);
    assert.equal(error.message, message);
  }
});

test('packaged login errors keep the message and classify failed routing, transport and authentication', () => {
  const temporary = { kind: 'service_unavailable', input: 'not_accepted' };
  const auth = { kind: 'auth_required', login: 'Codex 账号' };
  for (const [cause, failure, code] of [
    [new Error('workspace routing discovery failed'), temporary, -32603],
    [new Error('error sending request: proxy connect failed'), temporary, -32603],
    [new Error('invalid peer certificate: UnknownIssuer'), temporary, -32603],
    [new Error('DNS error: failed to lookup address information'), temporary, -32603],
    [new SignInAgain('这台机器没有 Codex 登录'), auth, -32000],
    [new Error('Your access token could not be refreshed. Please log out and sign in again.'), auth, -32000],
    [new Error('unexpected status 401 Unauthorized'), auth, -32000],
    [new Error('读不了钥匙串里的 Codex 登录'), undefined, -32603],
  ]) {
    const error = new CodexLoginError(cause);
    assert.equal(error.message, `封装 Codex 没能登录 Codex 账号：${cause.message}`);
    assert.equal(error.code, code);
    const classified = codexFailureData(error, 'not_accepted')._meta?.coda?.failure;
    assert.deepEqual(classified, failure);
    if (classified) assert.equal(agentValueProblem('failure.json', classified), null);
  }
});

test('a sign-in that failed keeps its code, message and category beside what was used before it', () => {
  class RequestError extends Error { constructor(code, message, data) { super(message); Object.assign(this, { code, data }); } }
  const usages = codexUsage(), state = { sessionId: 's', codaModel: 'gpt-5.5', codaRequested: null }, count = { inputTokens: 5, outputTokens: 1 };
  usages.notice('s', { method: 'turn/started', params: { turn: { id: 't' } } });
  usages.notice('s', { method: 'thread/tokenUsage/updated', params: { threadId: 's', turnId: 't', tokenUsage: { total: count, last: count } } });
  const login = new CodexLoginError(Object.assign(new Error('没有选'), { code: 'no_selection' })), failed = failedWithUsage(login, state, RequestError, usages);
  assert.deepEqual([failed.code, failed.message, failed.data._meta.coda.failure], [login.code, login.message, login.data._meta.coda.failure]);
  assert.equal(failed.data._meta.coda.usage.totalTokens, 6);
});

test('native service failures expose facts; quota, authentication and bad requests never inherit Internal error retryability', () => {
  const classify = (info, message = 'Internal error') => codexFailureData({ code: -32603, message: 'Internal error',
    data: { codexErrorInfo: info, message } }, 'accepted')._meta?.coda?.failure;
  for (const info of ['internalServerError', 'serverOverloaded', { responseStreamDisconnected: { httpStatusCode: 502 } },
    { responseTooManyFailedAttempts: { httpStatusCode: null } }]) assert.deepEqual(classify(info), { kind: 'service_unavailable', input: 'accepted' });
  assert.deepEqual(classify('usageLimitExceeded'), { kind: 'quota_exhausted' });
  for (const info of ['unauthorized', 'contextWindowExceeded', 'sessionBudgetExceeded', 'badRequest',
    'sandboxError', 'threadRollbackFailed', 'cyberPolicy', { httpConnectionFailed: { httpStatusCode: 401 } }]) assert.equal(classify(info), undefined);
  assert.equal(codexFailureData({ code: -32603, message: 'Internal error', data: 'Usage limit reached' }, 'not_accepted')._meta, undefined);
  assert.deepEqual(codexFailureData({ code: -32603, message: 'Internal error' }, 'not_accepted')._meta.coda.failure,
    { kind: 'service_unavailable', input: 'not_accepted' });
});

// Codex's refresh failures, from the strings of its binary (RefreshTokenFailedReason).
test('a ChatGPT login whose token cannot be refreshed is auth_required; a bad key, a bare 401 or 403 and Cloudflare are not', () => {
  const classify = (message, info = 'unauthorized', where = 'message') => codexFailureData({ code: -32603, message: 'Internal error',
    data: { codexErrorInfo: info, [where]: message } }, 'accepted');
  for (const message of ['Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.',
    'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
    'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
    'Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.',
    'Your access token could not be refreshed. Please log out and sign in again.']) {
    for (const where of ['message', 'details']) {
      const data = classify(message, 'unauthorized', where);
      assert.equal(agentValueProblem('failure.json', data._meta.coda.failure), null, message);
      assert.deepEqual(data._meta.coda.failure, { kind: 'auth_required', login: 'ChatGPT 账号' }, message);
      assert.equal(data[where], message);
    }
  }
  // A string payload is the whole reason: it stays in the error's message, not replaced by the generic `Internal error`.
  const said = 'Your access token could not be refreshed. Please log out and sign in again.';
  const opaque = codexFailureData({ code: -32603, message: 'Internal error', data: said }, 'accepted');
  assert.equal(opaque._meta.coda.failure.kind, 'auth_required');
  const explained = explainCodexError({ id: 1, error: { code: -32603, message: 'Internal error', data: opaque } });
  assert.match(explained.error.message, /Your access token could not be refreshed\. Please log out and sign in again\./);
  for (const [message, info] of [['Incorrect API key provided: sk-xxxx', 'unauthorized'], ['unexpected status 401 Unauthorized: Missing bearer or basic authentication in header', 'unauthorized'],
    ['unexpected status 403 Forbidden: You do not have access to this model', 'unauthorized'], ['Unauthorized', 'unauthorized'],
    ['unexpected status 403 Forbidden: <html><title>Just a moment...</title>cf-ray: 8f1a2b3c4d5e6f7a-SIN</html>', { httpConnectionFailed: { httpStatusCode: 403 } }],
    ['{"status":401,"error":{"message":"Invalid API key"}}', { httpConnectionFailed: { httpStatusCode: 401 } }],
    ['Failed to refresh token: connection reset', 'other']])
    assert.equal(classify(message, info)._meta?.coda?.failure, undefined, message);
});

test('the native error patch is tied to the locked adapter', async () => {
  const source = await readFile(resolveFrom('codex', '@agentclientprotocol/codex-acp'), 'utf8');
  assert.match(reportedCodexFailures(source), /codexFailureData/);
  assert.throws(() => reportedCodexFailures(source.replace('  async handleFailedTurn(turn) {', 'changed() {')), /no longer matches/);
});

test('error adaptation preserves the response identity, code and data and only uses textual explanations once', () => {
  const reply = { jsonrpc: '2.0', id: 'prompt-1', error: { code: -32603, message: 'Internal error',
    data: { message: '  请求失败  ', details: '请求失败', context: { diagnostic: 'not user-facing' } } } };
  const explained = explainCodexError(reply);
  assert.deepEqual(explained, { ...reply, error: { ...reply.error, message: 'Internal error\n\n请求失败' } });
  assert.equal(explainCodexError(explained), explained);
  assert.equal(reply.error.message, 'Internal error');
  for (const unchanged of [
    { jsonrpc: '2.0', id: 'ok', result: { stopReason: 'end_turn' } },
    { jsonrpc: '2.0', method: 'session/update', params: { text: 'Internal error' } },
    { jsonrpc: '2.0', id: 'bad', error: { code: -32602, message: 'Invalid params', data: { message: {}, details: ['diagnostic'], field: 'test' } } },
  ]) assert.equal(explainCodexError(unchanged), unchanged);
});

// A plain ACP client only needs error.message. Exercise the locked adapter's actual data.message, data.details and
// string data failures through the plugin entry, including the failure before a session exists.
for (const [method, reason, env] of [
  ['session/prompt', "model 'gpt-6.1-sol' is not enabled in rustponsesapi", { FAKE_CODEX_MODEL_ERROR: 'usageLimitExceeded' }],
  ['session/prompt', 'Account source unavailable before starting the turn', { FAKE_CODEX_RPC_ERROR_METHOD: 'turn/start' }],
  ['session/new', 'Failed to load config: invalid test configuration', { FAKE_CODEX_RPC_ERROR_METHOD: 'thread/start' }],
]) test(`Codex entry puts ${env.FAKE_CODEX_RPC_ERROR_METHOD ?? 'model-service'} failures in ACP error.message`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-errors-')), codex = join(root, 'codex');
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`);
  await chmod(codex, 0o700);
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...process.env, ...env, FAKE_CODEX_RPC_ERROR: reason, FAKE_CODEX_STATE: root, CODEX_PATH: codex, CODEX_HOME: join(root, 'home') } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
  const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined);
  const session = await request('session/new', { cwd: root, mcpServers: [] });
  if (method === 'session/prompt') assert.equal(session.error, undefined);
  const reply = method === 'session/new' ? session : await request(method, { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'original task' }] });
  assert.equal(reply.error?.code, -32603);
  assert.ok(reply.error.message.includes(reason), reply.error.message);
  if (method === 'session/new') assert.ok(reply.error.message.includes('Check '), reply.error.message);
  if (env.FAKE_CODEX_RPC_ERROR_METHOD === 'turn/start') {
    const again = await request(method, { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'continue' }] });
    assert.equal(again.result?.stopReason, 'end_turn', JSON.stringify(again));
  }
});

for (const [name, env, input] of [
  ['native internal server error', { FAKE_CODEX_MODEL_ERROR: 'internalServerError', FAKE_CODEX_MODEL_MESSAGE: 'Internal error' }, 'accepted'],
  ['native stream failure', { FAKE_CODEX_MODEL_ERROR: JSON.stringify({ responseStreamDisconnected: { httpStatusCode: 500 } }), FAKE_CODEX_MODEL_MESSAGE: 'stream disconnected before completion' }, 'accepted'],
  ['model unavailable', { FAKE_CODEX_MODEL_ERROR: 'badRequest' }, 'accepted'],
  ['failed completion without an error notification', { FAKE_CODEX_MODEL_ERROR: 'internalServerError', FAKE_CODEX_MODEL_MESSAGE: 'Internal error', FAKE_CODEX_TERMINAL_ONLY: '1' }, 'accepted'],
  ['rejected turn start', { FAKE_CODEX_RPC_ERROR_METHOD: 'turn/start', FAKE_CODEX_RPC_ERROR: 'Internal error' }, 'not_accepted'],
  ['quota exhausted', { FAKE_CODEX_MODEL_ERROR: 'usageLimitExceeded' }, 'quota'],
  ['quota without an error notification', { FAKE_CODEX_MODEL_ERROR: 'usageLimitExceeded', FAKE_CODEX_TERMINAL_ONLY: '1' }, 'quota'],
  ['quota with reset', { FAKE_CODEX_MODEL_ERROR: 'usageLimitExceeded', FAKE_CODEX_MODEL_MESSAGE: 'Usage limit reached; try again at 2026-11-11T19:00:00Z' }, 'quota'],
  ['authentication failed', { FAKE_CODEX_MODEL_ERROR: 'unauthorized' }, null],
  ['login expired', { FAKE_CODEX_MODEL_ERROR: 'unauthorized', FAKE_CODEX_MODEL_MESSAGE: 'Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.' }, 'login'],
  ['invalid arguments', { FAKE_CODEX_MODEL_ERROR: 'badRequest', FAKE_CODEX_MODEL_MESSAGE: 'Invalid tool arguments' }, null],
]) test(`Codex reports ${name} for Coda to classify without retrying in the plugin`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-service-')), codex = join(root, 'codex');
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...process.env, ...env, FAKE_CODEX_STATE: root, CODEX_PATH: codex, CODEX_HOME: join(root, 'home') } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const session = await request('session/new', { cwd: root, mcpServers: [] });
  assert.equal(session.error, undefined);
  const reply = await request('session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'original task' }] });
  assert.ok(reply.error, JSON.stringify(reply));
  const resetAt = env.FAKE_CODEX_MODEL_MESSAGE?.includes('2026-11-11') ? '2026-11-11T19:00:00.000Z' : null;
  assert.deepEqual(reply.error.data?._meta?.coda?.failure, input === 'quota' ?
    { kind: 'quota_exhausted', ...(resetAt ? { resetAt } : {}) } : input === 'login' ? { kind: 'auth_required', login: 'ChatGPT 账号' } : input ? { kind: 'service_unavailable', input } : undefined);
  if (resetAt) assert.match(reply.error.message, /try again at <t:2026-11-11T19:00:00Z>/);
  assert.equal((await readFile(join(root, 'prompts.ndjson'), 'utf8')).trim().split('\n').length, 1);
});

for (const [name, env, failure] of [
  ['quota exhausted', { FAKE_CODEX_MODEL_ERROR: 'usageLimitExceeded' }, { kind: 'quota_exhausted' }],
  ['a service failure', { FAKE_CODEX_MODEL_ERROR: 'internalServerError', FAKE_CODEX_MODEL_MESSAGE: 'Internal error' }, { kind: 'service_unavailable', input: 'accepted' }],
  ['content blocked', { FAKE_CODEX_MODEL_ERROR: 'cyberPolicy', FAKE_CODEX_MODEL_MESSAGE: 'blocked' }, undefined],
]) test(`a turn Codex failed with ${name} tells what it used beside its failure, and the next turn only its own`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-spent-')), codex = join(root, 'codex');
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...process.env, ...env, FAKE_CODEX_TOKENS: '2', FAKE_CODEX_STATE: root, CODEX_PATH: codex, CODEX_HOME: join(root, 'home') } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const session = await request('session/new', { cwd: root, mcpServers: [] });
  const ask = () => request('session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'task' }] });
  const { error } = await ask(), { usage, ...coda } = error.data._meta.coda;
  assert.deepEqual(coda, failure ? { failure } : {});
  assert.equal(error.data.codexErrorInfo, env.FAKE_CODEX_MODEL_ERROR);
  assert.deepEqual([usage.totalTokens, usage.inputTokens, usage.outputTokens, usage.cachedReadTokens], [60, 30, 20, 10]);
  assert.equal((await ask()).result.usage.totalTokens, 60);
});

for (const [name, env, lend, failure] of [
  ['the runner of a lent session ends', { FAKE_CODEX_EXIT: '7' }, {}, { kind: 'session_ended' }],
  ['the lender could not refresh its login', { FAKE_CODEX_MODEL_ERROR: 'unauthorized' }, { fault: '出借的登录不可用' }, undefined],
  ['a lent session meets its limit', { FAKE_CODEX_MODEL_ERROR: 'usageLimitExceeded' }, {}, { kind: 'quota_exhausted' }],
]) test(`the sealed entry tells what a failed turn used: ${name}`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-lend-spent-'));
  const script = `
    import { startIsolatedAcp } from '${new URL('../../../plugins/codex/agent/sealed-entry.mjs', import.meta.url)}';
    const lend = {};
    process.on('SIGUSR2', () => Object.assign(lend, ${JSON.stringify(lend)}));
    await startIsolatedAcp({ root: process.cwd(), workspace: '/workspace/view/ws', mounted: true, lend,
      launch: { command: process.execPath, args: ['--import', 'data:text/javascript,process.send({})', ${JSON.stringify(fixture)}], env: process.env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] } });`;
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} --input-type=module -e ${quote(script)}`,
    cwd: root, env: { ...process.env, ...env, FAKE_CODEX_TOKENS: '2', FAKE_CODEX_THREAD: '01a2cbe8-7dca-7370-b23c-12cc8f3482af', FAKE_CODEX_STATE: root, HOME: root, CODEX_HOME: root } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const session = await request('session/new', { cwd: root, mcpServers: [] });
  assert.equal(session.error, undefined, JSON.stringify(session));
  if (lend.fault) { process.kill(peer.child.pid, 'SIGUSR2'); await new Promise(resolve => setTimeout(resolve, 200)); }
  const { error } = await request('session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'task' }] });
  assert.ok(error);
  if (lend.fault) assert.equal(error.message, lend.fault);
  assert.deepEqual(error.data?._meta?.coda?.failure, failure);
  assert.equal(error.data?._meta?.coda?.usage?.totalTokens, 60, JSON.stringify(error));
});

test('Codex quota reset comes only from the failed request, with no machine-time-zone guesses', () => {
  const seconds = Date.parse('2026-11-11T19:00:00Z') / 1000;
  for (const data of [
    { message: JSON.stringify({ error: { type: 'usage_limit_reached', resets_at: seconds } }) },
    { message: 'Quota exhausted', additionalDetails: JSON.stringify({ error: { resets_at: seconds } }) },
    { message: 'Usage limit reached; try again at 2026-11-11T19:00:00Z' },
  ]) {
    const error = { message: 'Internal error', data: { ...data, codexErrorInfo: 'usageLimitExceeded' } };
    const result = codexFailureData(error, 'accepted');
    assert.deepEqual(result._meta.coda.failure, { kind: 'quota_exhausted', resetAt: '2026-11-11T19:00:00.000Z' });
    assert.deepEqual(error.data, { ...data, codexErrorInfo: 'usageLimitExceeded' });
    const reply = { id: 1, error: { ...error, data: result } };
    const explained = explainCodexError(reply);
    assert.equal(explainCodexError(explained), explained);
  }
  for (const message of ['Quota exhausted', 'try again at 7pm', 'try again in 5 minutes', 'try again at 2026-13-11T19:00:00Z',
    'try again at 2026-02-30T19:00:00Z',
    JSON.stringify({ error: { resets_at: null } }), JSON.stringify({ error: { resets_at: -1 } })]) {
    const result = codexFailureData({ message: 'Internal error', data: { message, codexErrorInfo: 'usageLimitExceeded' } });
    assert.deepEqual(result._meta.coda.failure, { kind: 'quota_exhausted' });
  }
});

// Codex's HTTP failure message is `unexpected status <status>: <response body>, url: …` (its binary's format string); the bodies are
// OpenAI API's documented 429 responses: `insufficient_quota` ("You exceeded your current quota…") and `rate_limit_exceeded`.
test('a 429 Codex reports as an HTTP failure is quota only on the provider\'s own quota wording, otherwise a rate limit with its suggested wait', () => {
  const http = (status, body, extra = {}) => ({ code: -32603, message: 'Internal error', data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: status } },
    message: `unexpected status ${status}: ${JSON.stringify(body)}, url: https://api.openai.com/v1/responses, request id: req_1`, ...extra } });
  const failure = (error, input = 'accepted') => codexFailureData(error, input)._meta?.coda?.failure;
  const quota = { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' } };
  assert.deepEqual(failure(http(429, quota)), { kind: 'quota_exhausted' });
  assert.deepEqual(failure(http(429, { error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', resets_at: Date.parse('2026-11-11T19:00:00Z') / 1000 } })),
    { kind: 'quota_exhausted', resetAt: '2026-11-11T19:00:00.000Z' });
  const limited = message => ({ error: { message, type: 'tokens', code: 'rate_limit_exceeded' } });
  assert.deepEqual(failure(http(429, limited('Rate limit reached for gpt-5 in organization org-x on tokens per min (TPM): Limit 30000. Please try again in 1m30.5s.'))),
    { kind: 'service_unavailable', input: 'accepted', retryAfterMs: 90_500 });
  assert.deepEqual(failure(http(429, limited('Rate limit reached. Please try again in 20ms.')), 'not_accepted'),
    { kind: 'service_unavailable', input: 'not_accepted', retryAfterMs: 20 });
  assert.deepEqual(failure(http(429, limited('Rate limit reached.'))), { kind: 'service_unavailable', input: 'accepted' });
  // The failure is also found in the other places the adapter puts its text, and the original error stays readable.
  const details = http(429, quota); details.data = { codexErrorInfo: details.data.codexErrorInfo, details: details.data.message };
  assert.deepEqual(failure(details), { kind: 'quota_exhausted' });
  const bare = http(429, limited('Rate limit reached.')); delete bare.data.message;
  assert.equal(codexFailureData(bare, 'accepted').details, 'Internal error');
  // Not a 429, not an HTTP failure, or an authentication error: unchanged.
  assert.equal(failure(http(400, quota)), undefined);
  assert.equal(failure(http(401, limited('Rate limit reached.'))), undefined);
  assert.equal(failure(http(403, quota)), undefined);
  assert.equal(failure(http(429, quota, { codexErrorInfo: 'badRequest' })), undefined);
});

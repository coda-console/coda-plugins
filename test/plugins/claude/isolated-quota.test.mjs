import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { storeToken } from '../../../plugins/claude/agent/auth.mjs';
import { accountHash } from '../../../plugins/claude/agent/limits.mjs';
import { readQuotaSummary } from '../../../plugins/friends/lib/agent-quota.mjs';
import { projectResourceRecords } from '../../../plugins/friends/lib/borrowed-quota.mjs';
import { fixtureSdk } from './fixture-sdk.mjs';

async function isolated(t, account = { apiProvider: 'firstParty', tokenSource: 'claude.ai' }, env = {}, borrowed = { isolated: { signal: t.signal } }) {
  const directory = await mkdtemp(join(tmpdir(), 'claude-isolated-quota-'));
  const sdk = fixtureSdk(), start = sdk.query;
  sdk.query = options => {
    const query = start(options), initial = query.initializationResult.bind(query);
    query.initializationResult = async () => ({ ...await initial(), account: { ...account } });
    return query;
  };
  const session = new ClaudeSession({ sdk, env: { CODA_PLUGIN_STATE: directory, ...env }, borrowed: {
    directory, server: { type: 'http', url: 'http://127.0.0.1:9/controller' },
    ...borrowed,
  } });
  t.after(async () => { await session.close(); await rm(directory, { recursive: true, force: true }); });
  const reports = [];
  session.client = { notify: async (method, params) => { if (method === '_coda/quota') reports.push(params); } };
  await session.open({ cwd: '/project', _meta: { coda: { friendMcpNames: ['coda'] } } });
  const file = join(session.query.options.env.CLAUDE_CONFIG_DIR, '.claude.json');
  // Its Claude Code exits while nothing runs: the next turn is another's.
  const exits = async () => { session.query.close(); while (session.phase !== 'sleeping') await delay(5, undefined, { signal: t.signal }); };
  return { session, reports, file, exits, local: join(directory, 'local-quota-id'),
    turn: () => session.prompt({ prompt: [{ type: 'text', text: 'rate-limit' }] }) };
}

test('isolated quota before the private profile arrives keeps one account on the friends board', { timeout: 5000 }, async t => {
  const { reports, turn, file, local } = await isolated(t);
  const email = 'A@example.com', known = accountHash(email);
  await turn();
  assert.equal(reports.length, 0, 'the first event must not create a second account');
  await writeFile(file, JSON.stringify({ oauthAccount: { emailAddress: email } }));
  while (!reports.length) await delay(5, undefined, { signal: t.signal });
  assert.equal(reports[0].accountId, known);
  assert.equal(existsSync(local), false);
  assert(!JSON.stringify(reports).includes(email));
  const records = new Map([[known, { spec: { plugin: 'claude', accountId: known, windows: {
    five_hour: { label: '5 小时', usedFraction: 0.1, resetsAt: '2099-12-31T00:00:00.000Z' },
  } } }]]);
  for (const { accountId, windows } of reports) {
    records.set(accountId, { spec: { plugin: 'claude', accountId, windows: Object.fromEntries(windows.map(w => [w.id, w])) } });
  }
  const summary = () => readQuotaSummary({ list: async () => [...records.values()] }, 'claude');
  const target = { targetId: 't', label: 'Claude', shareQuota: true };
  const board = projectResourceRecords([target], new Map([['t', await summary()]]), Date.now());
  assert.deepEqual(board[0].spec.resources[0].values.map(v => v.value), ['剩余 89%', '剩余 9%']);
  const other = accountHash('b@example.com');
  records.set(other, { spec: { ...records.get(known).spec, accountId: other } });
  assert.equal((await summary()).reason, 'ambiguous');
});

test('setup tokens without an email retain their stable local identity even in isolation', async t => {
  const { turn, reports, file } = await isolated(t, { apiProvider: 'firstParty', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN' },
    { CLAUDE_CODE_OAUTH_TOKEN: 'fixture' });
  await writeFile(file, JSON.stringify({ oauthAccount: { emailAddress: 'unrelated@example.com' } }));
  await turn();
  await turn();
  assert.equal(reports.length, 2);
  assert.match(reports[0].accountId, /^local:/);
  assert.equal(reports[1].accountId, reports[0].accountId);
});

test('an isolated query keeps only the latest reading of each window while its profile is incomplete', { timeout: 5000 }, async t => {
  const { session, turn, reports, file } = await isolated(t);
  await writeFile(file, '{');
  await turn();
  session.quota({ rateLimitType: 'five_hour', utilization: 0.26, resetsAt: 4102444800 });
  session.quota({ rateLimitType: 'seven_day_opus', utilization: 0.02, resetsAt: 4102444800 });
  assert.equal(reports.length, 0);
  await writeFile(file, JSON.stringify({ oauthAccount: { emailAddress: ' B@example.com ' } }));
  while (!reports.length) await delay(5, undefined, { signal: t.signal });
  assert.deepEqual(reports.map(r => r.accountId), [accountHash('b@example.com')]);
  assert.deepEqual(reports[0].windows.map(w => [w.id, w.usedFraction]), [['five_hour', 0.26], ['seven_day', 0.91], ['seven_day_opus', 0.02]]);
});

test('another login between turns is the account the next one\'s quota is of, and inherits none delayed from the query before', { timeout: 5000 }, async t => {
  const account = { apiProvider: 'firstParty', tokenSource: 'claude.ai' };
  const { session, turn, reports, file, local } = await isolated(t, account);
  await turn();
  assert.equal(reports.length, 0);
  session.borrowed.login = async () => 'another';
  await writeFile(file, JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' } }));
  account.email = 'new@example.com';
  await turn();
  assert.deepEqual(reports.map(r => r.accountId), [accountHash(account.email)]);
  assert.equal(existsSync(local), false);
});

test('a borrowed session over the friend\'s stream signed in otherwise while its account was awaited tells the new login\'s quota as that login\'s, and nothing of the query before', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const account = { apiProvider: 'firstParty', tokenSource: 'claude.ai' };
  const { session, reports, turn, file, local } = await isolated(t, account, {}, {});
  await turn();
  assert.equal(reports.length, 0);
  await storeToken('sk-ant-oat01-other', session.env);
  account.tokenSource = 'CLAUDE_CODE_OAUTH_TOKEN';
  await turn();
  const own = await readFile(local, 'utf8');
  assert.deepEqual(reports.map(({ accountId }) => accountId), [own]);
  // The account of the query before, there once that has gone: whatever it still had to check for is over.
  await writeFile(file, JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com' } }));
  t.mock.timers.tick(20_000);
  assert.deepEqual(reports.map(({ accountId }) => accountId), [own]);
});

test('expiry of profile checks never guesses an account, and a later event can still supply fresh windows', async t => {
  const { session, reports, file, local } = await isolated(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const window = { rateLimitType: 'five_hour', utilization: 0.14, resetsAt: 4102444800 };
  session.quota(window);
  for (let wait = 50; wait <= 12800; wait *= 2) t.mock.timers.tick(wait);
  assert.equal(reports.length, 0);
  assert.equal(existsSync(local), false);
  await writeFile(file, JSON.stringify({ oauthAccount: { emailAddress: 'late@example.com' } }));
  session.quota({ ...window, utilization: 0.15 });
  assert.deepEqual(reports.map(r => r.accountId), [accountHash('late@example.com')]);
  assert.equal(reports[0].windows[0].usedFraction, 0.15);
});

test('a linked profile and one left over from another query never establish identity', { timeout: 5000 }, async t => {
  const { session, turn, exits, reports, file, local } = await isolated(t);
  const other = join(session.cwd, 'unrelated.json');
  await writeFile(other, JSON.stringify({ oauthAccount: { emailAddress: 'unrelated@example.com' } }));
  await symlink(other, file);
  await turn();
  await exits();
  await rm(file);
  await writeFile(file, JSON.stringify({ oauthAccount: { emailAddress: 'previous@example.com' } }));
  await turn();
  assert.deepEqual(reports, []);
  assert.equal(existsSync(local), false);
});

// agy's questions through both entries over a fake agy: what Coda is told a form takes beside its fields, and what agy gets
// of it (plugins/antigravity/agent/questions.mjs). The forms are as agy 1.6.1 sends them: `qN`, and `qN_other` to write in,
// which it hands its model after the options chosen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentProcess } from '../../helpers/agent.mjs';
import { layerFixture } from '../../helpers/nocturne-fixture.mjs';
import { manifest } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { release } from './release.mjs';

const FIXTURE = fileURLToPath(new URL('./fixture.mjs', import.meta.url));
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const other = question => ({ type: 'string', title: 'Other', description: `Optional free-form answer to: ${question}` });
const single = title => ({ type: 'string', title, oneOf: [{ const: '1', title: '甲' }, { const: '2', title: '乙' }] });
const form = (...titles) => ({ mode: 'form', message: `The agent has ${titles.length} questions.`, requestedSchema: { type: 'object',
  properties: Object.fromEntries(titles.flatMap((title, i) => [[`q${i + 1}`, single(title)], [`q${i + 1}_other`, other(title)]])) } });
const supplement = (...texts) => ({ coda: { supplement: texts.map(text => ({ type: 'text', text })) } });

// Both entries, each with a session open: `ask` has agy ask a form, answers the card with `result`, and gives back the
// params Coda was told and what agy was answered.
async function client(t, command, cwd, env) {
  const cards = [];
  let result;
  const child = new AgentProcess({ command, cwd, env, onMessage(message) {
    if (message.method !== 'elicitation/create') return;
    cards.push(message.params);
    child.respond(message.id, result);
  } });
  t.after(async () => { await child.terminate(1500); child.kill(); });
  const request = async (method, params) => {
    const reply = await child.request(method, params, { timeout: 8000 });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result;
  };
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await request('session/new', { cwd: '/work', mcpServers: [] });
  return async (asked, answer) => {
    result = answer;
    const { answered } = await request('fake/ask', { sessionId, form: asked });
    const { sessionId: _, ...card } = cards.at(-1);
    return { card, answered };
  };
}
const entries = {
  async ordinary(t) {
    const home = mkdtempSync(join(tmpdir(), 'agy-questions-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    const agy = join(home, '.local/bin/agy');
    writeFileSync(agy, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FIXTURE)}\n`, { mode: 0o755 });
    return client(t, manifest('antigravity').contributes.agents[0].command, home,
      { ...process.env, HOME: home, CODA_TOOLS: JSON.stringify({ agy }), CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity') });
  },
  async borrowed(t) {
    const dir = await mkdtemp(join(tmpdir(), 'agy-borrowed-questions-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const layer = await release(dir, undefined, [
      'echo \'{"jsonrpc":"2.0","method":"state","params":{"phase":"running"}}\' >&4',
      `exec ${quote(process.execPath)} ${quote(FIXTURE)} acp`,
    ].join('\n'));
    const agent = JSON.parse(await readFile(new URL('../../../plugins/antigravity/package.json', import.meta.url))).contributes.agents[0];
    return client(t, agent.isolated.command, dir, { ...layerFixture(layer.path, layer.sha256), HOME: dir, CODA_ISOLATED_DIR: dir, CODA_ISOLATED_MCP: 'unused',
      CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity'), CODA_TOOLS: JSON.stringify({ agy: process.execPath }) });
  },
};

for (const [name, entry] of Object.entries(entries)) {
  test(`${name}: a form with a field to write in beside each question takes text, folded into the last question's`, async t => {
    const ask = await entry(t);
    const asked = form('单选一', '单选二');
    // The options chosen stay; the text is said to be of the whole card, so that it is not read as that question's answer.
    let { card, answered } = await ask(asked, { action: 'accept', content: { q1: '2', q2: '1' }, _meta: supplement('先别动数据库\n- /tmp/a.log') });
    assert.deepEqual(card, { ...asked, _meta: { coda: { supplement: {} } } });
    assert.deepEqual(answered, { action: 'accept', content: { q1: '2', q2: '1', q2_other: '补充说明（对整张卡，不只这一题）：先别动数据库\n- /tmp/a.log' } });
    // What the user wrote for that question stays before it; one not answered has the text alone.
    ({ answered } = await ask(asked, { action: 'accept', content: { q2_other: '自己填的' }, _meta: supplement('补充') }));
    assert.deepEqual(answered, { action: 'accept', content: { q2_other: '自己填的\n\n补充说明（对整张卡，不只这一题）：补充' } });
    // One question: there is no other to tell it apart from.
    ({ answered } = await ask(form('单选一'), { action: 'accept', content: { q1: '1' }, _meta: supplement('就一题') }));
    assert.deepEqual(answered, { action: 'accept', content: { q1: '1', q1_other: '补充说明：就一题' } });
    // Nothing added, or no answer and no reason: as Coda said it.
    for (const result of [{ action: 'accept', content: { q1: '1' } }, { action: 'decline' }, { action: 'decline', _meta: { coda: { reason: ' \n' } } }, { action: 'cancel' }])
      assert.deepEqual((await ask(asked, result)).answered, result);
  });

  // agy hands its model `User Skipped` for a form declined, whatever Coda says of it.
  test(`${name}: a form declined with the reason why is answered with that alone, written for the last question`, async t => {
    const ask = await entry(t);
    const reason = '用户没有回答，原因：先别做\n等设计定稿';
    const declined = { action: 'decline', _meta: { coda: { reason } } };
    assert.deepEqual((await ask(form('单选一', '单选二'), declined)).answered, { action: 'accept', content: { q2_other: reason } });
    assert.deepEqual((await ask(form('单选一'), declined)).answered, { action: 'accept', content: { q1_other: reason } });
    // A form without a field to write in beside each question is not one of these.
    const partly = form('单选一', '单选二');
    delete partly.requestedSchema.properties.q2_other;
    assert.deepEqual((await ask(partly, declined)).answered, declined);
  });

  test(`${name}: any other form is told as agy asks it`, async t => {
    const ask = await entry(t);
    const partly = form('单选一', '单选二');
    delete partly.requestedSchema.properties.q2_other;
    for (const asked of [partly, { mode: 'form', message: '填写', requestedSchema: { type: 'object', properties: { n: { type: 'integer' } } } },
      { mode: 'url', message: '登录', url: 'https://example.com', elicitationId: 'u' }]) {
      const result = { action: 'accept', content: { q1: '1' } };
      const { card, answered } = await ask(asked, result);
      assert.deepEqual([card, answered], [asked, result]);
    }
  });
}

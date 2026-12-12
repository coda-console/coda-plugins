import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AgentProcess, clientCapabilities } from '../../helpers/agent.mjs';
import { minimalEnv } from '../../../plugins/pi/scripts/process-scope.mjs';
import { MIN_PI_VERSION } from '../../../plugins/pi/agent/pi-command.mjs';
import { checkFakeLive, assertCancelEvidence, assertResumeEvidence, fakePlugin } from './fake-live.mjs';

test('runtime checker drives real plugin through instructions, prompt, cancel, load and shutdown', async () => {
  assert.equal((await checkFakeLive()).ok, true);
});
test('handshake alone passes against the fake Pi', async () => {
  assert.equal((await checkFakeLive({ live: false })).ok, true);
});
test('fake live rejects Pi RPC failures rather than reporting skipped live as success', async () => {
  await assert.rejects(checkFakeLive({fail:'prompt'}),/退出|未通过|未执行/);
});
test('runtime rejects an obsolete Pi before any session starts', async () => {
  await assert.rejects(checkFakeLive({version:'1.0.0'}), /退出/);
});

test('loadSession:false in an isolated entry leaves session/load unverified and fails the check', async () => {
  const entry = new URL('../../../plugins/pi/agent/entry.mjs', import.meta.url), original = readFileSync(entry, 'utf8');
  try {
    await assert.rejects(checkFakeLive({ transformEntry: source => {
      assert.match(source, /loadSession: true/);
      return source.replace('loadSession: true', 'loadSession: false');
    } }), error => {
      assert.equal(error.report.ok, false);
      assert.equal(error.report.summary.fail, 0);
      assert.deepEqual(error.report.results.filter(r => r.status !== 'pass').map(r => [r.rule, r.status]), [['live.load', 'unverified']]);
      assert.match(error.report.results.find(r => r.rule === 'live.load').message, /未声明 loadSession/);
      return true;
    });
  } finally { assert.equal(readFileSync(entry, 'utf8'), original); }
});

const report = (...results) => ({ results: results.map(([rule, status = 'pass']) => ({ rule, status })) });
const start = (pid, id = 'abc') => ({kind:'start',pid,args:['--mode','rpc','--session-id',id]});
const prompt = pid => ({kind:'rpc',pid,command:{type:'prompt'}});
test('resume contract requires the checker\'s session/load pass and ordered same-session RPC evidence', () => {
  const resumed = report(['live.load']), records = [start(1),prompt(1),start(2),prompt(2)];
  assert.doesNotThrow(()=>assertResumeEvidence(resumed, records));
  assert.throws(()=>assertResumeEvidence(report(['live.load', 'unverified']), records), /session\/load/);
  assert.throws(()=>assertResumeEvidence(report(), records), /session\/load/);
  assert.throws(()=>assertResumeEvidence(resumed, [start(1),prompt(1)]), /第二个 Pi RPC/);
  assert.throws(()=>assertResumeEvidence(resumed, [start(1),start(2,'other'),prompt(2)]), /沿用/);
  assert.throws(()=>assertResumeEvidence(resumed, [start(1),prompt(2),start(2)]), /再次执行 prompt/);
  assert.throws(()=>assertResumeEvidence(resumed, [start(1),start(2),prompt(1)]), /再次执行 prompt/);
});

test('cancel evidence: a turn with Pi needs abort, a turn still being prepared must not reach Pi', () => {
  const rpc = (pid, type) => ({ kind: 'rpc', pid, command: { type } });
  const firstTwo = [start(1), prompt(1), { kind: 'settled', pid: 1, aborted: false }, prompt(1), { kind: 'settled', pid: 1, aborted: false }];
  const resumed = [start(2), prompt(2)];
  assert.doesNotThrow(() => assertCancelEvidence([...firstTwo, ...resumed]), 'cancelled while being prepared');
  assert.doesNotThrow(() => assertCancelEvidence([...firstTwo, prompt(1), rpc(1, 'clear_queue'), rpc(1, 'abort'), { kind: 'settled', pid: 1, aborted: true }, ...resumed]));
  assert.throws(() => assertCancelEvidence([...firstTwo, prompt(1), ...resumed]), /abort 未执行/, 'a prompt that slipped through to Pi');
  assert.throws(() => assertCancelEvidence([...firstTwo, prompt(1), rpc(1, 'abort'), ...resumed]), /真正结束/);
  assert.throws(() => assertCancelEvidence([...firstTwo, prompt(1), rpc(1, 'abort'), { kind: 'settled', pid: 1, aborted: true }, prompt(1), ...resumed]), /只应收到/);
});

// docs/agent-protocol.md「插话」, which the runtime checker does not send: a message into the turn going reaches Pi as
// `steer` and is answered injected; one after the turn has ended is answered promptRequired and starts nothing. The fake Pi
// holds the turn open (FAKE_PI_HOLD) until the test ends it with SIGUSR2, so no step depends on how fast anything runs.
test('steering into a running turn is injected as Pi steer; after the turn it is promptRequired', async t => {
  const { temp, plugin, fake, trace } = fakePlugin();
  const manifest = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'));
  let chunk;
  const chunked = new Promise(resolve => { chunk = resolve; });
  const updates = [];
  const agent = new AgentProcess({ command: manifest.contributes.agents[0].command, cwd: temp,
    onMessage: m => { if (m.method !== 'session/update') return; updates.push(m.params.update); if (m.params.update.sessionUpdate === 'agent_message_chunk') chunk(); },
    env: { ...minimalEnv(temp), CODA_NODE: process.execPath, CODA_PLUGIN_PATH: plugin, CODA_PLUGIN_STATE: join(temp, 'state'),
      CODA_PLUGIN_SETTINGS: JSON.stringify({ 'pi.commandPath': fake }), FAKE_PI_TRACE: trace, FAKE_PI_HOLD: '1', FAKE_PI_VERSION: MIN_PI_VERSION } });
  t.after(async () => { await agent.terminate(3000); agent.kill(); rmSync(temp, { recursive: true, force: true }); });
  const ask = async (method, params) => {
    const reply = await agent.request(method, params, { timeout: 15000 });
    assert.ok(reply.result, `${method}: ${JSON.stringify(reply.error)}`);
    return reply.result;
  };
  const records = () => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  const init = await ask('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() });
  assert.equal(init._meta.steering.supported, true);
  const { sessionId } = await ask('session/new', { cwd: temp, mcpServers: [] });
  const steer = text => ask('_session/steering', { sessionId, prompt: [{ type: 'text', text }], _meta: { steering: { idleBehavior: 'promptRequired' } } });

  assert.deepEqual(await steer('还没开始'), { outcome: 'promptRequired', reason: 'noRunningTurn' });
  const turn = ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: '数到三' }] });
  // The turn has begun once it says something; a turn that fails or times out first ends the wait at once.
  const early = await Promise.race([chunked.then(() => null), turn]);
  assert.equal(early, null, `这一轮没说话就结束了：${JSON.stringify(early)}`);
  assert.deepEqual(await steer('顺便说一句'), { outcome: 'injected' });
  assert.deepEqual(records().filter(r => r.command?.type === 'steer').map(r => r.command.message), ['顺便说一句']);
  const pi = records().findLast(r => r.kind === 'start' && r.args.includes('rpc')).pid;
  process.kill(pi, 'SIGUSR2');
  assert.equal((await turn).stopReason, 'end_turn');
  assert.ok(updates.some(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text === '插话收到'), 'Pi 在这一轮里收到了插话');
  assert.deepEqual(await steer('已经结束了'), { outcome: 'promptRequired', reason: 'noRunningTurn' });
  assert.equal(records().filter(r => r.command?.type === 'steer').length, 1, '这一轮结束后的插话不交给 Pi');
});

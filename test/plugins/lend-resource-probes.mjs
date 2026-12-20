// Shared T0 probes for resources that a Nocturne lending session must reclaim.
// The driver is deliberately protocol-neutral. Each plugin supplies only the model
// response and its isolated entry, so the same resource check covers every lender.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { layerFixture } from '../helpers/nocturne-fixture.mjs';
import { resolveLayer } from '../../plugins/antigravity/agent/lend.mjs';
import { fixture, server } from './lend-e2e.test.mjs';

export const RESOURCE_LIMITS = Object.freeze({ descriptors: 256, children: 256, threads: 256, heapMiB: 512, mappings: 65536 });
export const RESOURCE_TURNS = 301;
export const CALLS_PER_TURN = 1;
const failure = /EMFILE|too many open files|fork.*failed|failed to (?:create|allocate)|malloc|resource temporarily unavailable/i;
const shells = /^\/(?:bin|usr\/bin)\/(?:ba|z|fi)?sh$/;

const command = n => `printf resource-${n}`;

function modelReply(agent, call) {
  if (agent === 'antigravity') return { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'run_command', args: { CommandLine: call, toolSummary: 'resource probe', WaitMsBeforeAsync: 5000 } } }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'offline-resource-probe' };
  return { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model: 'offline-resource-probe', content: [{ type: 'tool_use', id: 'tool_' + randomUUID(), name: 'Bash', input: { command: call, description: 'resource probe' } }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
}

function modelText(agent) {
  return agent === 'antigravity'
    ? { candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'offline-resource-probe' }
    : { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
}

async function modelServer(t, agent, queue, root) {
  return server(t, async (req, res) => {
    const body = JSON.parse(await text(req));
    if (agent === 'claude' && req.url.includes('/v1/messages')) {
      const call = queue.shift();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      if (call) {
        event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tool_' + randomUUID(), name: 'Bash', input: {} } });
        event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: call, description: 'resource probe' }) } });
      } else {
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OK' } });
      }
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
      event('message_stop', {});
      return res.end();
    }
    const answer = queue.length ? modelReply(agent, queue.shift()) : modelText(agent);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  }, root);
}

function startAgent(f, agent, model, pluginPath, manifest, sha256, callback) {
  if (agent === 'antigravity') {
    const profile = join(f.root, 'profile.json'), login = join(f.root, 'token');
    return f.start(agent, { CODA_TOOLS: JSON.stringify({ agy: process.env.CODA_TEST_AGY }),
      ...resolveLayer().path === manifest ? {} : layerFixture(manifest, sha256),
      CODA_ANTIGRAVITY_TEST_PROFILE: profile, CODA_ANTIGRAVITY_TEST_LOGIN: login, CODA_ISOLATED_MCP: callback });
  }
  return f.start(agent, { ...layerFixture(manifest, sha256), ANTHROPIC_API_KEY: 'sk-ant-resource-' + randomUUID(), ANTHROPIC_BASE_URL: model,
    CODA_PLUGIN_STATE: join(f.root, 'plugin-state'), CODA_ISOLATED_MCP: callback, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' });
}

async function askApp(app, method, params) {
  return app.ask(method, params);
}

async function audit(directory) {
  const files = (await readdir(directory, { recursive: true }).catch(() => [])).filter(path => path.endsWith('state/audit.jsonl')).map(path => join(directory, path));
  const records = (await readdir(directory, { recursive: true }).catch(() => [])).filter(path => path.endsWith('lend.json')).map(path => join(directory, path));
  const stderr = [];
  for (const path of await readdir(directory, { recursive: true }).catch(() => [])) if (path.split('/').at(-1)?.startsWith('stderr-') && path.endsWith('.log')) stderr.push(join(directory, path));
  const events = (await Promise.all(files.map(path => readFile(path, 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
  const errors = events.filter(event => failure.test(JSON.stringify(event)));
  const value = (event, key) => Number(event[key] ?? event[`peak${key[0].toUpperCase()}${key.slice(1)}`] ?? 0);
  const fdPeaks = (await Promise.all(stderr.map(path => readFile(path, 'utf8')))).flatMap(text => [
    ...text.matchAll(/FDSOAK ev live=(\d+) limit=\d+/g), ...text.matchAll(/FDSOAK alloc fd=\d+ kind=\w+ open=(\d+)/g),
  ].map(match => Number(match[1])));
  const resourceValue = (event, key) => {
    if (key === 'descriptors') return 0;
    if (key === 'children') return value(event, 'children') || value(event, 'childProcesses') || value(event, 'processes');
    if (key === 'threads') return value(event, 'threads') || value(event, 'threadCount');
    if (key === 'heapMiB') return value(event, 'heapMiB') || value(event, 'heapBytes') / (1024 * 1024);
    return value(event, key);
  };
  const peak = Object.fromEntries(Object.keys(RESOURCE_LIMITS).map(key => [key, key === 'descriptors' ? fdPeaks.reduce((peak, value) => Math.max(peak, value), 0) : events.reduce((peak, event) => Math.max(peak, resourceValue(event, key)), 0)]));
  const counterNames = ['eventSlots', 'queues', 'socketFDs', 'nullFDs', 'streamFDs', 'imageFDs', 'counterFDs', 'epollFDs', 'kqueues', 'children', 'childProcesses', 'processes', 'threads', 'heapMiB', 'heapBytes'];
  const counters = Object.fromEntries(counterNames.map(name => [name, events.reduce((peak, event) => Math.max(peak, Number(event[name] ?? 0)), 0)]));
  const remoteSpawns = events.filter(event => event.op === 'remote-spawn' && !shells.test(event.path ?? event.target ?? event.command ?? event.program ?? ''))
    .map(event => ({ path: event.path ?? event.target ?? event.command ?? event.program ?? null, version: event.version ?? event.agentVersion ?? null, result: event.result }));
  return { files, records, events, errors, peak, counters, remoteSpawns };
}

export function verifyResourceAudit(report, { limits = RESOURCE_LIMITS, margin = 0.1 } = {}) {
  assert.deepEqual(report.errors, [], '资源审计出现 EMFILE、fork 或 malloc 失败');
  for (const [name, value] of Object.entries(report.peak)) {
    if (name in limits && value) assert.ok(value <= limits[name] * (1 - margin), `${name} 峰值 ${value} 超过余量要求`);
  }
}

export function nonShellRemoteSpawns(report) {
  return report.remoteSpawns;
}

export async function verifyNocturne(release, directory) {
  const executable = resolve(release, 'nocturne');
  if (!existsSync(executable)) return;
  for (const base of ['nocturne', 'layer']) for (const name of await readdir(join(directory, base)).catch(() => [])) {
    const state = join(directory, base, name, 'state');
    if (existsSync(join(state, 'audit.jsonl'))) execFileSync(executable, ['verify', state], { stdio: 'pipe' });
  }
}

export async function runResourceProbe(t, { agent, release = process.env.LEND_E2E_RELEASE, turns = RESOURCE_TURNS, calls = CALLS_PER_TURN } = {}) {
  assert.ok(release, '需要 LEND_E2E_RELEASE');
  const f = await fixture(t, undefined, { claude: agent === 'claude', coda: agent !== 'claude' });
  const manifest = join(release, 'manifest.json');
  const sha256 = createHash('sha256').update(await readFile(manifest)).digest('hex');
  const queue = [];
  const callback = f.project.callback ?? f.project.url;
  const model = await modelServer(t, agent, queue, agent === 'antigravity' ? f.root : undefined);
  const endpoint = agent === 'antigravity' ? 'https://model.nocturne.test:8080/gemini' : 'http://' + model;
  if (agent === 'antigravity') {
    const { writeFile } = await import('node:fs/promises');
    // The offline API-key fixture follows the consistency harness. It bypasses
    // cloudcode login, so agy's real-login `scutil --proxy` call is intentionally
    // outside this probe and remains covered by the live login check.
    await writeFile(join(f.root, 'profile.json'), JSON.stringify({ settings: { modelProvider: 'gemini' }, env: { GEMINI_API_KEY: 'fake-resource', GOOGLE_GEMINI_BASE_URL: endpoint }, network: { tcpDefault: 'deny', tlsRoots: join(f.root, 'ca.pem'), tcp: { 'model.nocturne.test:8080': model } } }));
    await writeFile(join(f.root, 'token'), JSON.stringify({ auth_method: 'consumer', token: { access_token: 'fake-resource', expiry: '2099-01-01T00:00:00Z' } }));
  }
  let app = startAgent(f, agent, endpoint, resolve('plugins', agent), manifest, sha256, callback);
  const logs = [];
  const init = { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: { providerMcpNames: ['coda.workspace-files'] } } }, session = { cwd: '/project', mcpServers: [], _meta: { coda: { friendMcpNames: ['workspace'] } } };
  await askApp(app, 'initialize', init);
  const { sessionId } = await askApp(app, 'session/new', session);
  for (let turn = 0; turn < turns; turn++) {
    const snapshot = join(f.directory, 'snapshots/saved.json');
    const snapshotBefore = agent === 'antigravity' && existsSync(snapshot) ? statSync(snapshot).mtimeMs : 0;
    queue.push(...Array.from({ length: calls }, (_, i) => command(turn * calls + i)));
    await askApp(app, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: `resource probe ${turn}` }] });
    assert.equal(queue.length, 0, `${agent} 第 ${turn + 1} 轮没有完成全部工具调用`);
    if (turn + 1 < turns) {
      if (agent === 'antigravity') {
        const until = Date.now() + 20_000;
        while ((!existsSync(snapshot) || statSync(snapshot).mtimeMs <= snapshotBefore) && Date.now() < until) await delay(100);
        assert.ok(existsSync(snapshot) && statSync(snapshot).mtimeMs > snapshotBefore && statSync(snapshot).size > 0, `${agent} 第 ${turn + 1} 轮没有生成空闲快照`);
      }
      logs.push(app.log());
      await app.close();
      app = startAgent(f, agent, endpoint, resolve('plugins', agent), manifest, sha256, callback);
      await askApp(app, 'initialize', init);
      await askApp(app, 'session/load', { ...session, sessionId });
    }
    await delay(10);
  }
  logs.push(app.log());
  await app.close();
  const report = await audit(f.directory);
  assert.ok(report.records.length && report.files.length, `${agent} 未在 Nocturne 客体中运行：lend.json=${report.records.length}，audit=${report.files.length}，stderr=${logs.join('').slice(-2000)}`);
  assert.ok(Object.values(report.counters).some(value => value > 0), `${agent} 客体审计没有资源计数`);
  verifyResourceAudit(report);
  await verifyNocturne(release, f.directory);
  const output = process.env.CODA_TEST_CONSISTENCY_OUT;
  if (output) {
    await mkdir(output, { recursive: true });
    const releaseInfo = JSON.parse(await readFile(manifest, 'utf8'));
    await writeFile(join(output, `${agent}-resource-report.json`), JSON.stringify({ agent, release, manifestSha256: sha256, artifacts: releaseInfo.artifacts,
      turns, calls, totalCalls: turns * calls,
      peak: report.peak, counters: report.counters, auditFiles: report.files, lendFiles: report.records, remoteSpawns: nonShellRemoteSpawns(report).map(item => ({ agent, version: process.env[`CODA_TEST_${agent.toUpperCase()}_VERSION`] ?? 'unknown', ...item })) }, null, 2) + '\n');
  }
  return { agent, release, version: process.env[`CODA_TEST_${agent.toUpperCase()}_VERSION`] ?? 'unknown', turns, calls, totalCalls: turns * calls, report,
    remoteSpawns: nonShellRemoteSpawns(report).map(item => ({ agent, version: process.env[`CODA_TEST_${agent.toUpperCase()}_VERSION`] ?? 'unknown', ...item })) };
}

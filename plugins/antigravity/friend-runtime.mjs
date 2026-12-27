import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { addAbortListener } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { readFrames } from '@coda-console/protocol/frames';
import plugin from './package.json' with { type: 'json' };
import { registerRuntime } from './isolated-runtime.mjs';
import { antigravityAdapter } from './agent/lend-adapter.mjs';
import { selectLayer, runLend } from './agent/lend.mjs';
import { CatalogError, choices, LIMITS, modelOption, readCatalog } from './agent/catalog.mjs';
import { readLogin as readCredential, rpc, supported } from './agent/sealed-runtime.mjs';
export { readLogin, signIn } from './agent/sealed-runtime.mjs';

const KIND = 'antigravity/friend-runtime@1';
const RESOLVE_AGY = fileURLToPath(new URL('./scripts/resolve-agy.mjs', import.meta.url));
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const MAX_BYTES = 1024 * 1024;
// What a borrower whose Coda predates the Nocturne Nocturne lending is answered on the friend stream (`session`).
export const OUTDATED = 'Antigravity 出借已改为在 Nocturne 中运行，请借用方把 Coda 更新到支持 Nocturne 出借的版本';
let dispose;

// A lent agy runs only in nocturne, through Core's isolated runtime (`coda/agent-runtime@1`, agent/isolated-entry.mjs).
// The friend stream (`session`) is what borrowers whose Coda predates that still open: no agy, Nocturne or anything else is started
// for it; the first request it is written is answered with the error OUTDATED and the stream ends. `probeLaunch` starts the
// catalog probe's agy, in nocturne as lent sessions run.
export async function activate(coda, { probeLaunch = runLend, recheckLogin = readCredential } = {}) {
  const links = new Map();
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const root = await realpath(coda.plugin.state);
  const { id } = await coda.put({ kind: KIND, key: 'local' }, { spec: {} });
  const stream = await coda.stream(KIND, 'session', async (request, { caller, signal }) => {
    if (caller.plugin !== 'friends' || caller.friend) throw fail('forbidden', 'Antigravity 借用只接本机好友插件');
    const query = new URL(request.url).searchParams;
    const connection = query.get('connection'), grant = query.get('grant');
    if (!UUID.test(connection) || !UUID.test(grant)) throw fail('invalid_input', 'Antigravity 借用连接无效');
    if (request.method === 'POST') {
      const link = links.get(connection);
      if (!link || link.grant !== grant || link.stop.signal.aborted) throw fail('not_found', 'Antigravity 借用会话已断开');
      const frames = readFrames(request.body, { maxBytes: MAX_BYTES });
      try {
        const { value, done } = await frames.next();
        if (done || value?.jsonrpc !== '2.0' || !(await frames.next()).done)
          throw fail('invalid_input', '写入 Antigravity 须含一条 ACP 消息');
        if (value.method && Object.hasOwn(value, 'id')) link.asked.resolve(value.id);
      } finally { await frames.return(); }
      return new Response(null, { status: 204 });
    }
    const participant = query.get('participant'), bridge = query.get('bridge');
    if (request.method !== 'GET' || !UUID.test(participant) || !UUID.test(bridge) || links.has(connection))
      throw fail('invalid_input', 'Antigravity 借用参数无效或已连接');
    const link = { grant, stop: new AbortController(), asked: Promise.withResolvers() };
    const live = AbortSignal.any([link.stop.signal, signal]);
    links.set(connection, link);
    async function* refusal() {
      try {
        yield { ready: true };
        const ended = new Promise(resolve => { if (live.aborted) resolve(); else live.addEventListener('abort', resolve, { once: true }); });
        const asked = await Promise.race([link.asked.promise.then(id => ({ id })), ended]);
        if (asked) yield { ...rpc, id: asked.id, error: { code: -32603, message: OUTDATED } };
      } finally { links.delete(connection); }
    }
    return new Response(coda.frames.write(refusal(), { heartbeatMs: 15_000 }), { headers: { 'content-type': 'application/x-ndjson' } });
  });
  // The friend sessions of a grant: the links of its friend stream end, and what earlier versions kept of it goes.
  const forget = await coda.handle(KIND, 'forget', async ({ grant }, { caller }) => {
    if (caller.plugin !== 'friends' || caller.friend || !UUID.test(grant)) throw fail('forbidden', '无权清理 Antigravity 借用会话');
    for (const link of links.values()) if (link.grant === grant) link.stop.abort();
    await rm(join(root, 'friend-sessions', grant), { recursive: true, force: true });
    return {};
  });
  const runtime = supported(process.platform) && await registerRuntime(coda, {
    agent: 'antigravity', title: 'Antigravity',
    recheckLogin,
    async discoverCatalog(signal, previous, candidates) {
      const { descriptor } = antigravityAdapter();
      const check = await selectLayer(candidates, descriptor, signal);
      const failed = reason => ({ models: [], failed: true, installed: false, reason });
      if (!check.supported) return failed(check.message);
      const source = await boundAgy(coda, signal);
      if (!source) return failed('出借机没有可用的 Antigravity');
      const harness = createHash('sha256');
      try {
        for await (const chunk of createReadStream(source, { signal })) harness.update(chunk);
      } catch { return failed('无法核对出借机的 Antigravity'); }
      const key = JSON.stringify([check.identity, check.release.sha256, check.runnerDigest, harness.digest('hex'), plugin.version, descriptor.requires]);
      if (previous?.key === key) {
        const credentials = await recheckLogin(signal).then(token => token ? 'ready' : 'missing', () => 'error');
        return { ...previous, credentials };
      }
      const result = await discoverCatalog(root, source, check, probeLaunch, signal);
      return { ...result, key };
    },
  });
  dispose = () => {
    const discovery = runtime && runtime();
    for (const link of links.values()) link.stop.abort();
    stream.dispose();
    forget.dispose();
    return discovery;
  };
  return id;
}

export function deactivate() {
  const close = dispose;
  dispose = undefined;
  return close?.();
}

async function discoverCatalog(root, source, located, launch, cancellation) {
  const stop = new AbortController();
  const signal = AbortSignal.any([cancellation, stop.signal, AbortSignal.timeout(LIMITS.collect)]);
  const directory = await mkdtemp(join(root, 'catalog-probe-'));
  const input = new PassThrough(), output = new PassThrough();
  const frames = readFrames(Readable.toWeb(output), { maxBytes: MAX_BYTES });
  let status, outcome, agentCapabilities, failure, callId = 0;
  const done = launch(antigravityAdapter({ source, catalog: true }), { directory, located, input, output, signal,
    onReadiness: value => { status = value; }, onLog: log => console.error(log.message) }).finally(() => output.end());
  try {
    async function call(method, params) {
      const id = ++callId;
      input.write(JSON.stringify({ ...rpc, id, method, params }) + '\n');
      for (;;) {
        const frame = await frames.next();
        signal.throwIfAborted();
        if (frame.done) throw new Error('Antigravity 目录探测提前结束');
        if (frame.value.id !== id || frame.value.method) continue;
        if (frame.value.error) throw Object.assign(new Error(frame.value.error.message), { data: frame.value.error.data });
        if (method === 'initialize') agentCapabilities = frame.value.result.agentCapabilities;
        return frame.value.result;
      }
    }
    const { initial, byModel } = await readCatalog(call, { cwd: '/workspace/view/home/.tmp', mcpServers: [] });
    const model = modelOption(initial.configOptions);
    const named = ({ value: id, name }) => ({ id, ...(name ? { name } : {}) });
    const models = choices(model).map(choice => {
      const effort = byModel[choice.value].find(option => option?.category === 'thought_level' && option.type === 'select');
      return { ...named(choice), efforts: choices(effort).map(named) };
    });
    return { models, defaultModel: model.currentValue, agentCapabilities, credentials: status.credentials.state, installed: true };
  } catch (error) {
    failure = error;
  } finally {
    stop.abort();
    try { await frames.return(); }
    finally { outcome = await done; }
    await rm(directory, { recursive: true, force: true });
  }
  // Judged only once the runner has ended: the readiness of a refused start can follow the ACP error it answers with.
  // A refused start and a configuration agy answers stay as they are; any other failure may pass. Only a refusal has a
  // `reason` in `data.nocturne`: the runner answers so too when a guest that started ends midway. A signal that ends a runner
  // which refused nothing is no refusal, though runLend reports one for it.
  const killed = !!(outcome?.signal && outcome.unreported);
  const retry = (status?.installed !== false || killed) && !failure.data?.nocturne?.reason && !(failure instanceof CatalogError) && !cancellation.aborted;
  return { models: [], failed: true, agentCapabilities, installed: false, ...retry && { retry },
    credentials: status?.credentials.state, reason: status?.catalog.reason ?? '出借机 Antigravity 模型目录探测失败' };
}

// The shared host has no CODA_TOOLS. Coda gives the binding to processes it starts for this plugin.
async function boundAgy(coda, signal) {
  const child = await coda.spawn(process.execPath, [RESOLVE_AGY]);
  using abort = addAbortListener(signal, () => child.kill());
  child.stderr.resume();
  const [output, { code }] = await Promise.all([text(child.stdout), child.exited]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error('无法读取出借机上的 Antigravity CLI 绑定');
  return JSON.parse(output);
}

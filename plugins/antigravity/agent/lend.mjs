// lend@1. All three independently published plugins carry this file (scripts/check-plugins.mjs).
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import plugin from '../package.json' with { type: 'json' };

const mismatch = '出借运行器与插件版本不匹配';
const startup = {
  64: '出借运行器启动参数无效', 65: '插件给出的适配器描述无效', 66: mismatch,
  69: '出借运行器未就绪', 70: '出借运行器内部错误',
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Old providers report only the fallback mount and its reason.
export function projectInstructions({ aligned, root, machineName, platform, osVersion, shell, fileScope } = {}) {
  const system = [platform, osVersion].filter(Boolean).join(' ');
  const details = [system, shell && `shell：${shell}`].filter(Boolean).join('，');
  if (!machineName && !details && !root && !fileScope) return '';
  const whole = fileScope === 'project-root';
  const workspace = root && (aligned || whole) ? `，工作区：${root}` : '';
  const scope = whole ? '原生文件工具可访问项目机上的任意路径。'
    : '原生文件工具只能访问工作区。读取工作区外的文件请用 cat、head 等命令。';
  return `命令在${machineName || '项目机'}上执行${details ? `（${details}）` : ''}${workspace}。${scope}`;
}

export const reasons = Object.freeze({
  'provider-missing': '出借机未安装 Nocturne 沙箱提供方',
  'artifact-invalid': 'Nocturne 制品校验失败',
  'not-enabled': '出借机尚未放行 Nocturne',
  'needs-setup': '出借机 Nocturne 待初始化',
  unavailable: '出借机 Nocturne 不可用或安全检查失败',
  'binding-mismatch': '会话绑定的沙箱提供方不匹配',
  'artifact-missing': '出借机缺少 Nocturne 制品',
  'manifest-invalid': '出借运行器制品清单无效',
  'manifest-digest-mismatch': '出借运行器制品清单摘要不符',
  'runner-digest-mismatch': '出借运行器制品摘要不符',
  'nocturne-digest-mismatch': 'Nocturne 制品摘要不符',
  'platform-mismatch': 'Nocturne 制品与出借机平台不符',
  'version-unreadable': '无法查询出借运行器版本',
  'protocol-mismatch': mismatch,
  'feature-missing': '出借端 Nocturne 缺少',
});

export function compatibility(code, version = '', missing = [], reason = reasons[code]) {
  const supported = code === 'supported' || code === 'covered';
  const result = { supported, code, missing, version };
  if (supported) return result;
  // Only the plugin's own requirements can supply feature names.
  const features = code === 'feature-missing' ? ' ' + missing.join('、') : '';
  const versions = version ? `（Nocturne ${version}，${plugin.displayName} ${plugin.version}）` : '';
  return { ...result, message: reason + features + versions };
}

export function takeCandidates(env = process.env) {
  const raw = env.CODA_AGENT_SANDBOX_CANDIDATES;
  delete env.CODA_AGENT_SANDBOX_CANDIDATES;
  if (raw === undefined) return [];
  try {
    const candidates = JSON.parse(raw);
    if (Array.isArray(candidates)) return candidates;
  } catch {}
  throw new Error('沙箱候选快照无效');
}

export function hasMcp(candidates) {
  return candidates.some(({ provider, spec, status, verified }) => provider === 'coda' && spec.interface === 'mcp-builtin'
    && spec.implementation === 'mcp' && verified === true && status.enabled === true && status.state === 'ready');
}

// The host holds the snapshot lease until this particular contribution settles.
export function sandboxCatalog(coda, id, probe) {
  const kind = 'coda/agent-runtime@1';
  let queue = Promise.resolve();
  const handle = coda.protocols.register(kind, 'sandbox-catalog', async ({ record, candidates }) => {
    if (record.kind !== kind || record.id !== id) return;
    const run = () => probe(candidates);
    queue = queue.then(run, run);
    await queue;
  });
  return () => { handle.dispose(); return queue; };
}

export const nocturne = { provider: 'nocturne', implementation: 'nocturne' };

// Only absence means a pre-binding session. Unreadable or malformed bindings must never match.
export async function readBinding(path) {
  try {
    const { provider, implementation, engine } = JSON.parse(await readFile(path, 'utf8'));
    return { provider, implementation, ...engine === 'mirror' && { engine } };
  } catch (error) {
    if (error.code !== 'ENOENT') return {};
  }
}

// The engine is no part of the match: with `engine-mirror` gone, a session begun on the mirror engine still opens, on the default one.
export function matches(binding, identity) {
  return binding.provider === identity.provider && binding.implementation === identity.implementation;
}

function refusal({ spec, status, verified, failureCode, resolved }) {
  const { enabled, state, reasonCode } = status;
  const fail = (code, fallback = false) => ({ ...compatibility(code), fallback });
  if (enabled === false) return fail(state === 'needs-setup' ? state : 'not-enabled', true);
  if (enabled !== true) return fail('unavailable');
  if (reasonCode === 'artifact-invalid' || failureCode === 'artifact-invalid') return fail('artifact-invalid');
  if (state === 'needs-setup') return fail(state);
  if (reasonCode === 'platform-unsupported') return fail('platform-mismatch', true);
  if (reasonCode === 'artifact-missing') return fail('artifact-missing', true);
  if (reasonCode === 'protocol-mismatch' || spec.interface !== 'lend@1' || spec.workspace !== 'native-fs'
    || !['vm', 'process-sandbox'].includes(spec.isolation)) return fail('protocol-mismatch');
  if (reasonCode || state !== 'ready') return fail('unavailable');
  if (failureCode === 'platform-unsupported') return fail('platform-mismatch', true);
  if (failureCode === 'artifact-missing') return fail(failureCode, true);
  if (verified !== true || !resolved?.manifestPath || !resolved.manifestSha256 || !resolved.binaries?.['nocturne-lend'] || !resolved.binaries.nocturne) return fail('artifact-invalid');
}

export async function selectLayer(candidates, descriptor, signal, { binding, requestProjectRoot, check } = {}) {
  // An initialize frame may precede a legacy load. Prefer the original implementation.
  const key = c => JSON.stringify([c.provider === nocturne.provider && c.spec.implementation === nocturne.implementation ? 0 : 1,
    c.provider, c.spec.implementation, c.id]);
  const external = candidates.filter(c => c.provider !== 'coda').sort((a, b) => key(a).localeCompare(key(b), 'en'));
  let failure;
  for (const candidate of external) {
    // `engine-mirror` in the record's features puts new sessions, and those already on it, on Nocturne's mirror engine. It is no
    // feature of the runner's: `version` does not announce it.
    const engine = candidate.spec.features?.includes('engine-mirror') && (!binding || binding.engine === 'mirror') && { engine: 'mirror' };
    const identity = { provider: candidate.provider, implementation: candidate.spec.implementation, ...engine };
    if (binding && !matches(binding, identity)) continue;
    let result = refusal(candidate);
    if (!result) {
      const { manifestPath: path, manifestSha256: sha256, binaries } = candidate.resolved;
      const release = { path, sha256, binaries, ...engine };
      result = await locate(release, descriptor, signal, requestProjectRoot);
      if (result.supported && check) result = await check(result, release);
      if (result.supported) return { ...result, identity, release };
    }
    if (!failure || failure.fallback && !result.fallback) failure = result;
  }
  if (!failure) return { ...compatibility(binding ? 'binding-mismatch' : 'provider-missing'), fallback: !binding };
  return { ...failure, fallback: !binding && !!failure.fallback };
}

async function verifyLayer(release) {
  const { path, sha256 } = release;
  const bytes = await readFile(path).catch(() => null);
  if (!bytes) return compatibility('artifact-missing');
  if (digest(bytes) !== sha256) return compatibility('manifest-digest-mismatch');
  let manifest;
  try { manifest = JSON.parse(bytes); } catch {}
  const invalid = compatibility('manifest-invalid');
  const files = manifest?.files ?? manifest?.artifacts;
  if (manifest?.schema !== 'nocturne-release@1' || !Array.isArray(files) || ('files' in manifest && 'artifacts' in manifest)) return invalid;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  if (manifest.platform && manifest.platform !== process.platform + '/' + process.arch && manifest.platform !== `${process.platform}/${arch}`) return compatibility('platform-mismatch');
  const directory = await realpath(dirname(path)).catch(() => null);
  if (!directory) return compatibility('artifact-missing');
  let binary, runnerDigest;
  for (const name of ['nocturne-lend', 'nocturne']) {
    const entries = files.filter(a => a?.name === name);
    const [entry] = entries;
    if (entries.length !== 1 || typeof entry.path !== 'string' || entry.path.startsWith('/') || entry.path.split('/').includes('..')) return invalid;
    const target = await realpath(join(directory, entry.path)).catch(() => null);
    if (!target) return compatibility('artifact-missing');
    if (!target.startsWith(directory + sep) || release.binaries && target !== release.binaries[name]) return invalid;
    const file = await readFile(target).catch(() => null);
    if (!file) return compatibility('artifact-missing');
    if (file.length !== entry.size || digest(file) !== entry.sha256)
      return compatibility(name === 'nocturne-lend' ? 'runner-digest-mismatch' : 'nocturne-digest-mismatch');
    if (name === 'nocturne-lend') {
      binary = target;
      runnerDigest = entry.sha256;
    }
  }
  return { binary, runnerDigest, manifest };
}

// execFile can reject on abort before the child has closed its pipes.
export async function probeFile(file, args, options) {
  const run = promisify(execFile)(file, args, options);
  const closed = new Promise(resolve => run.child.once('close', resolve));
  try { return await run; }
  finally { await closed; }
}

export async function locate(release, descriptor, signal, requestProjectRoot = false) {
  const verified = await verifyLayer(release);
  if (verified.message) return verified;
  let version;
  try {
    const { stdout } = await probeFile(verified.binary, ['version', '--json'], { env: {}, timeout: 15_000, killSignal: 'SIGKILL', signal });
    version = JSON.parse(stdout);
  } catch { return compatibility('version-unreadable'); }
  if (version?.schema !== 'nocturne-lend-version@1' || !Array.isArray(version.protocols) || !Array.isArray(version.features))
    return compatibility('version-unreadable');
  const short = typeof version.version === 'string' && /^(?:[a-f0-9]{7,12}|\d{1,4}\.\d{1,4}\.\d{1,4})$/.test(version.version)
    ? version.version : '';
  if (!version.protocols.includes(descriptor.schema)) return compatibility('protocol-mismatch', short);
  const missing = descriptor.requires.filter(feature => !version.features.includes(feature));
  if (missing.length) return compatibility('feature-missing', short, missing);
  return { ...verified, ...compatibility('supported', short), projectRoot: requestProjectRoot && version.features.includes('project-root'),
    runnerVersion: versionLabel(version), supportsNetStats: version.features.includes('net-stats'),
    supportsStartupFiles: version.features.includes('startup-files'), supportsExecRead: version.features.includes('exec-read'),
    ...release.engine && { engine: release.engine } };
}

// Runtime diagnostics are sanitized here and nowhere else: only values that fit these shapes ever leave the lend.
const VERSION = /^[0-9A-Za-z._+-]{1,40}$/;
const versionLabel = ({ version, commit }) => [version, typeof commit === 'string' ? commit.slice(0, 12) : commit]
  .find(value => typeof value === 'string' && VERSION.test(value));
const COUNTERS = ['tcpLimit', 'dialTimeout', 'dialFailed', 'tcpReadError', 'tcpWriteError', 'tcpRestoreReset', 'dnsNameLimit'];
const BUCKETS = ['0', '<64KiB', '64KiB-1MiB', '1MiB-16MiB', '16MiB-128MiB', '>=128MiB'];
const counter = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;

// Null unless every field of the generation's network counters is as expected.
function networkStats(network) {
  if (network?.scope !== 'generation' || !COUNTERS.every(key => counter(network[key]))
    || !['rxBytesBucket', 'txBytesBucket'].every(key => BUCKETS.includes(network[key]))) return null;
  return Object.fromEntries(['scope', ...COUNTERS, 'rxBytesBucket', 'txBytesBucket'].map(key => [key, network[key]]));
}

function generationMeta({ engine, generation, restored }) {
  return { engine: ['hardware', 'software'].includes(engine) ? engine : undefined,
    generation: counter(generation) ? generation : undefined, restored: typeof restored === 'boolean' ? restored : undefined };
}

// Observe both directions without re-encoding ACP. Request ids are scoped to the sender.
function activity(adapter) {
  const pending = [new Set(), new Set()], partial = ['', ''];
  let revision = 0;
  function observe(stream, side) {
    const decoder = new StringDecoder();
    function data(chunk) {
      revision++;
      const lines = (partial[side] + decoder.write(chunk)).split('\n');
      partial[side] = lines.pop();
      for (const line of lines) {
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.id != null) {
          if (frame.method) pending[side].add(frame.id);
          else pending[1 - side].delete(frame.id);
        }
      }
    }
    stream.on('data', data);
    return () => stream.off('data', data);
  }
  // quietMs is measured before the output pipe. Re-timing it here can reject the only check for this turn.
  async function idle({ quietMs, pending: count }, signal) {
    if (count !== 0 || !(quietMs > 0) || partial.some(Boolean) || pending.some(ids => ids.size)) return false;
    const before = revision;
    return await within(500, signal, adapter.idle) === true && revision === before;
  }
  return { observe, idle };
}

async function within(ms, signal, work) {
  const timer = AbortSignal.timeout(ms);
  const live = AbortSignal.any([signal, timer]);
  const cancelled = new Promise(resolve => live.addEventListener('abort', () => resolve(null), { once: true }));
  try { return await Promise.race([work(live), cancelled]); } catch { return null; }
}

async function answer({ method, params }, adapter, frames, signal, directory, state) {
  if (method === 'mcp.ready' && adapter.writeMcp) {
    if (state?.phase !== 'running' || params.session !== state.session || params.generation !== state.generation)
      return { error: { code: -32603, message: 'MCP 配置代次不符' } };
    try {
      await adapter.writeMcp(directory, state.mcpServers, signal);
      return { result: {} };
    } catch { return { error: { code: -32603, message: 'MCP 配置写入失败' } }; }
  }
  if (method === 'credential.read' || method === 'credential.commit') {
    const credential = adapter.descriptor.credentials.find(c => c.id === params.id && c.version === params.version);
    if (credential?.writeback) {
      const read = method === 'credential.read';
      const result = await within(read ? 3800 : 4200, signal, live =>
        read ? adapter.readCredential(live) : adapter.commitCredential(params, live));
      if (result) return { result };
      return { error: { code: -32603, message: read ? '凭据读取失败' : '凭据写回失败' } };
    }
    if (method === 'credential.read') {
      const bytes = credential && await within(4000, signal, adapter.readCredential);
      return { result: { data: bytes ? Buffer.from(bytes).toString('base64') : null } };
    }
  }
  if (method === 'idle.check') {
    return { result: { idle: !!await frames?.idle(params, signal) } };
  }
  return { error: { code: -32601, message: 'Method not found' } };
}

// Catalog discovery and publication remain with the plugin. Only message is public, never detail or stderr.
export async function runLend(adapter, { manifest, located, directory, callback, input = process.stdin, output = process.stdout,
  stderr = process.stderr, signal, onReadiness, onState, onLog, onRuntime }) {
  let readiness, current, running = false, generation = {}, sampleId = 0;
  const samples = new Map();
  function report({ installed, credentials = 'error', message, detail }) {
    if (detail) onLog?.({ level: 'error', message: detail });
    readiness = { installed, published: true, credentials: { state: credentials },
      catalog: installed ? { state: 'probing' } : { state: 'error', reason: message } };
    onReadiness?.(readiness);
  }
  const { binary, message, projectRoot, runnerVersion, supportsNetStats, supportsStartupFiles, engine } = located
    ?? await locate(manifest, adapter.descriptor, signal, adapter.requestProjectRoot);
  if (signal?.aborted) return { code: 0 };
  if (message) {
    report({ installed: false, message });
    return { readiness, preflight: true };
  }
  // XDG_RUNTIME_DIR: where the runner finds this user's systemd manager on Linux.
  const env = { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback,
    ...process.env.XDG_RUNTIME_DIR && { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } };
  const child = spawn(binary, ['run'], { env, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] });
  const [, , , description, channel] = child.stdio;
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  // A preflight refusal can close any of these pipes before the write completes.
  child.on('error', () => report({ installed: false, message: '出借运行器启动失败' }));
  for (const stream of [child.stdin, description, channel]) stream.on('error', () => {});
  const { descriptor } = adapter;
  // Only a run that may be snapshotted asks whether it is idle; any other's stdio is piped unread.
  const frames = descriptor.requires.includes('idle-snapshot') && descriptor.idleSnapshot !== false ? activity(adapter) : null;
  const requests = new AbortController();
  const stop = () => {
    requests.abort();
    channel.end('{"jsonrpc":"2.0","method":"stop"}\n');
  };
  signal?.addEventListener('abort', stop, { once: true });
  const lines = createInterface({ input: channel });
  lines.on('error', () => requests.abort());
  lines.on('line', async line => {
    const rpc = JSON.parse(line);
    if (rpc.id != null && !rpc.method) samples.get(rpc.id)?.(rpc.error ? null : networkStats(rpc.result?.network));
    else if (rpc.id != null && !requests.signal.aborted) {
      const reply = await answer(rpc, adapter, frames, requests.signal, directory, current);
      if (channel.writable) channel.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...reply }) + '\n');
    } else if (rpc.method === 'readiness') report(rpc.params);
    else if (rpc.method === 'state') {
      current = rpc.params;
      if (current.phase === 'running') {
        running = true;
        generation = generationMeta(current);
      }
      onState?.(current);
    } else if (rpc.method === 'log') onLog?.(rpc.params);
  });
  // The only question the plugin asks the runner. Anything but a clean, quick answer is null: it must never hold up a reply.
  onRuntime?.({
    info: () => ({ ...(runnerVersion && { runnerVersion }), ...generation }),
    sampleNetworkStats: () => !supportsNetStats || current?.phase !== 'running' || !channel.writable || requests.signal.aborted
      ? Promise.resolve(null)
      : new Promise(resolve => {
        const id = ++sampleId;
        const done = value => { clearTimeout(timer); samples.delete(id); resolve(value); };
        const timer = setTimeout(done, 200, null);
        samples.set(id, done);
        try { channel.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'network.stats', params: {} }) + '\n', error => error && done(null)); }
        catch { done(null); }
      }),
  });
  // A runner without `startup-files` refuses the whole description for the field.
  const { startupFiles, ...plain } = descriptor, described = supportsStartupFiles ? descriptor : plain;
  description.end(JSON.stringify({ ...described,
    ...projectRoot && { requires: [...described.requires, 'project-root'], projectRoot: true },
    ...engine && { engine } }));
  const detach = frames?.observe(input, 0);
  frames?.observe(child.stdout, 1);
  input.pipe(child.stdin);
  child.stdout.pipe(output, { end: false });
  child.stderr.pipe(stderr, { end: false });
  const exit = await closed;
  requests.abort();
  signal?.removeEventListener('abort', stop);
  input.unpipe(child.stdin);
  detach?.();
  if (!running && readiness?.installed !== false && exit.code !== 0)
    report({ installed: false, message: startup[exit.code] ?? '出借运行器启动失败' });
  return { ...exit, readiness };
}

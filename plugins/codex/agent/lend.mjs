// lend@1. All three independently published plugins carry this file (scripts/check-plugins.mjs).
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join } from 'node:path';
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

export function resolveLayer(path, sha256, { pin = plugin.layerManifestSha256, from = import.meta.url } = {}) {
  if (path || sha256) {
    if (!path || !sha256) return { message: 'Layer 开发覆盖须同时填写制品清单路径和 SHA-256' };
    if (!isAbsolute(path) || basename(path) !== 'manifest.json') return { message: 'Layer 制品清单路径须为 manifest.json 的绝对路径' };
    return { path, sha256: sha256.toLowerCase() };
  }
  const name = `@coda-console/layer-${process.platform}-${process.arch}`;
  try {
    const pkg = createRequire(from).resolve(`${name}/package.json`);
    return { path: join(dirname(pkg), 'manifest.json'), sha256: pin };
  } catch { return { message: `出借机未安装 Layer 平台包 ${name}` }; }
}

// Recheck both files even when reusing the catalog, without executing either.
export async function verifyLayer({ path, sha256, message }) {
  if (message) return { message };
  const bytes = await readFile(path).catch(() => null);
  if (!bytes) return { message: '出借机缺少出借运行器制品清单' };
  if (digest(bytes) !== sha256) return { message: '出借运行器制品清单摘要不符' };
  let manifest;
  try { manifest = JSON.parse(bytes); } catch {}
  const invalid = { message: '出借运行器制品清单无效' };
  if (manifest?.schema !== 'layer-release@1' || !Array.isArray(manifest.artifacts) || basename(path) !== 'manifest.json') return invalid;
  const directory = await realpath(dirname(path));
  let binary;
  for (const [name, label] of [['layer-lend', '出借运行器'], ['layer', 'Layer']]) {
    const entries = manifest.artifacts.filter(a => a?.name === name);
    const [entry] = entries;
    if (entries.length !== 1 || typeof entry.path !== 'string' || basename(entry.path) !== entry.path) return invalid;
    const target = await realpath(join(directory, entry.path)).catch(() => null);
    if (!target) return { message: `出借机缺少${label}` };
    if (dirname(target) !== directory) return { message: `${label}与制品清单不在同一目录` };
    const file = await readFile(target).catch(() => null);
    if (!file) return { message: `出借机缺少${label}` };
    if (file.length !== entry.size || digest(file) !== entry.sha256) return { message: `${label}制品摘要不符` };
    if (name === 'layer-lend') binary = target;
  }
  return { binary };
}

export async function locate(manifest, descriptor, signal, requestProjectRoot = false) {
  const { binary, message } = await verifyLayer(manifest);
  if (message) return { message };
  let version;
  try {
    const { stdout } = await promisify(execFile)(binary, ['version', '--json'], { env: {}, timeout: 15_000, signal });
    version = JSON.parse(stdout);
  } catch { return { message: '无法查询出借运行器版本' }; }
  if (version?.schema !== 'layer-lend-version@1' || !Array.isArray(version.protocols) || !version.protocols.includes(descriptor.schema)
    || !Array.isArray(version.features) || descriptor.requires.some(feature => !version.features.includes(feature))) return { message: mismatch };
  if (requestProjectRoot && version.features.includes('project-root')) return { binary, projectRoot: true };
  return { binary };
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
        if (side === 1) adapter.onFrame?.(frame);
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
    return { result: { idle: await frames.idle(params, signal) } };
  }
  return { error: { code: -32601, message: 'Method not found' } };
}

// Catalog discovery and publication remain with the plugin. Only message is public, never detail or stderr.
export async function runLend(adapter, { manifest, directory, callback, input = process.stdin, output = process.stdout,
  stderr = process.stderr, signal, onReadiness, onState, onLog }) {
  let readiness, current, running = false;
  function report({ installed, credentials = 'error', message, detail }) {
    if (detail) onLog?.({ level: 'error', message: detail });
    readiness = { installed, published: true, credentials: { state: credentials },
      catalog: installed ? { state: 'probing' } : { state: 'error', reason: message } };
    onReadiness?.(readiness);
  }
  const { binary, message, projectRoot } = await locate(manifest, adapter.descriptor, signal, adapter.requestProjectRoot);
  if (signal?.aborted) return { code: 0 };
  if (message) {
    report({ installed: false, message });
    return { readiness };
  }
  const env = { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback };
  const child = spawn(binary, ['run'], { env, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] });
  const [, , , description, channel] = child.stdio;
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  // A preflight refusal can close any of these pipes before the write completes.
  child.on('error', () => report({ installed: false, message: '出借运行器启动失败' }));
  for (const stream of [child.stdin, description, channel]) stream.on('error', () => {});
  const frames = activity(adapter);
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
    if (rpc.id != null && !requests.signal.aborted) {
      const reply = await answer(rpc, adapter, frames, requests.signal, directory, current);
      if (channel.writable) channel.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...reply }) + '\n');
    } else if (rpc.method === 'readiness') report(rpc.params);
    else if (rpc.method === 'state') {
      current = rpc.params;
      if (current.phase === 'running') running = true;
      onState?.(current);
    } else if (rpc.method === 'log') onLog?.(rpc.params);
  });
  const { descriptor } = adapter;
  description.end(JSON.stringify(projectRoot
    ? { ...descriptor, requires: [...descriptor.requires, 'project-root'], projectRoot: true }
    : descriptor));
  const detach = frames.observe(input, 0);
  frames.observe(child.stdout, 1);
  input.pipe(child.stdin);
  child.stdout.pipe(output, { end: false });
  child.stderr.pipe(stderr, { end: false });
  const exit = await closed;
  requests.abort();
  signal?.removeEventListener('abort', stop);
  input.unpipe(child.stdin);
  detach();
  if (!running && readiness?.installed !== false && exit.code !== 0)
    report({ installed: false, message: startup[exit.code] ?? '出借运行器启动失败' });
  return { ...exit, readiness };
}

// The clean room experiment (off by default): agy run by the Layer's `agy-cleanroom` entry, whose interface its launcher is given
// the paths of in this machine's settings. The entry is handed agy, its whole-file SHA-256, a session ID, a private parent for the
// session's HOME, the model relay's socket and the socket of an MCP endpoint served here; anything else of the guest it fixes itself.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { listedWhole, privateDirectory, rpc } from './sealed-runtime.mjs';

const MAX_BYTES = 1024 * 1024;
// How long the entry is given to wind its session up, after EOF and then after SIGTERM, before it is killed.
const GRACE_MS = 5000;
const UNLISTED = '主控 MCP 未列出全部已授权工具';
// A tool as agy's one server lists it: the workspace's as it is, a named source's under `<name>__`.
const merged = (server, tool) => server ? `${server}__${tool}` : tool;
// What the guest's ACP session is opened in (its own empty directory).
export const GUEST_CWD = '/workspace/view/tmp';
// The agy builds the release gate passed on a Mac with HVF (scripts/antigravity-cleanroom-gate.mjs), by whole-file SHA-256.
const VERIFIED = new URL('../cleanroom-verified.json', import.meta.url);
export const UNVERIFIED = 'agy 版本未经门禁验证';

// Whether the release gate verified this agy (its path `agy`, its digest `sha256`). One it did not is started all the same: that it
// was not is only logged, and said in the readiness (friend-runtime.mjs).
export async function gateVerified(agy, sha256) {
  if (JSON.parse(await readFile(VERIFIED, 'utf8')).agy.some(entry => entry.sha256 === sha256)) return true;
  console.warn(`净室实验：${UNVERIFIED}（${agy}，SHA-256 ${sha256}）`);
  return false;
}

// The experiment as the settings Coda hands this process give it, or null when it is off. `cache` and `layerCache` are the files of
// the digests of agy and of the Layer (agyDigest).
export function cleanroomSettings(env, cache, layerCache) {
  let settings;
  try { settings = JSON.parse(env.CODA_PLUGIN_SETTINGS || '{}'); } catch { return null; }
  if (settings['antigravity.cleanroom'] !== true) return null;
  return { layer: settings['antigravity.cleanroomLayer'] || '', layerSha256: settings['antigravity.cleanroomLayerSha256'] || '',
    relay: settings['antigravity.cleanroomModelRelay'] || '', cache, layerCache };
}

export const EXITED_UNREADY = '净室入口在会话就绪前退出：退出码 0';
export const LAYER_PATH_UNSET = '未设置 Layer 路径';
export const LAYER_UNSET = '未设置 Layer 摘要';
export const LAYER_MISMATCH = 'Layer 摘要不符';
export const LAYER_RELATIVE = 'Layer 路径不是绝对路径';
export const LAYER_UNREADABLE = 'Layer 读取失败';
export const LAYER_NOT_FILE = 'Layer 不是普通文件';

// Why the Layer at `layer` may not be started, or null if its whole-file SHA-256 is `expected`, the one the launcher keeps in its
// settings (nowhere beside the Layer, nor taken from the Layer as it is the first time). The path is absolute, so the file looked at
// is the one started whatever the directory either runs in. What is told of it is logged: its path and actual digest, if it was read.
// The readiness and the launch both ask this of what the settings give, set or not.
export async function layerRefusal({ layer, layerSha256: expected, layerCache }) {
  const refuse = (reason, detail) => {
    console.warn(`净室实验：${reason}（${layer}${detail ? `，${detail}` : ''}）`);
    return reason;
  };
  if (!layer) return refuse(LAYER_PATH_UNSET);
  if (!isAbsolute(layer)) return refuse(LAYER_RELATIVE);
  let sha256, failure;
  try { sha256 = await agyDigest(layer, layerCache); } catch (error) { failure = error.code ?? error.message; }
  if (!expected) return refuse(LAYER_UNSET, failure ? `读取失败：${failure}` : `SHA-256 ${sha256}`);
  if (failure === NOT_REGULAR) return refuse(LAYER_NOT_FILE);
  if (failure) return refuse(`${LAYER_UNREADABLE}：${failure}`);
  return sha256 === expected.trim().toLowerCase() ? null : refuse(LAYER_MISMATCH, `SHA-256 ${sha256}`);
}

const NOT_REGULAR = 'NOT_REGULAR';

// A cache as agyDigest writes it: anything else (not an object, a field missing or of another type) is a cache that is damaged.
const wellFormed = cached => typeof cached?.path === 'string' && ['size', 'mtimeMs', 'ino', 'ctimeMs'].every(key => Number.isFinite(cached[key]))
  && typeof cached.sha256 === 'string' && /^[0-9a-f]{64}$/.test(cached.sha256);

// agy's (or the Layer's: each in a cache file of its own) whole-file SHA-256, worked out again only when its size, mtime, inode or
// ctime is not the one `cacheFile` was written for (a file replaced, or written over in place, with its size and mtime kept). A cache
// that is not there, cannot be parsed or is not in the form written is a miss (the last two are logged as a cache that cannot be read). Its metadata and the content come from one open file, never from two lookups of
// the path (a link pointed elsewhere between them), and what is written is not kept if the metadata changed while it was read. The
// plugin process (its readiness) and the entries (their launches) refresh it at once: it is written whole, to a file of its own beside
// it renamed over it. A cache that cannot be read, written or cleaned up after is logged, and the digest is the same: only the file
// itself, read and hashed, can fail it. The file is opened without waiting (a FIFO
// with no writer would hold the open for ever) and refused unless it is a regular file, by the descriptor's own metadata.
export async function agyDigest(path, cacheFile) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = await file.stat();
    if (!stats.isFile()) throw Object.assign(new Error(`${path} 不是普通文件`), { code: NOT_REGULAR });
    const { size, mtimeMs, ino, ctimeMs } = stats;
    let cached;
    try {
      cached = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (!wellFormed(cached)) throw new Error('格式不对');
    } catch (error) {
      cached = undefined;
      if (error.code !== 'ENOENT') console.warn(`净室实验：摘要缓存读取失败（${cacheFile}）：${error.message}`);
    }
    if (cached?.path === path && cached.size === size && cached.mtimeMs === mtimeMs && cached.ino === ino && cached.ctimeMs === ctimeMs) return cached.sha256;
    const hash = createHash('sha256');
    await pipeline(file.createReadStream({ autoClose: false }), hash);
    const sha256 = hash.digest('hex');
    const after = await file.stat();
    if (after.size !== size || after.mtimeMs !== mtimeMs || after.ino !== ino || after.ctimeMs !== ctimeMs) return sha256;
    const staged = `${cacheFile}.${randomUUID()}`;
    try {
      await writeFile(staged, JSON.stringify({ path, size, mtimeMs, ino, ctimeMs, sha256 }), { mode: 0o600 });
      await rename(staged, cacheFile);
    } catch (error) {
      console.warn(`净室实验：摘要缓存写入失败（${cacheFile}）：${error.message}`);
      await rm(staged, { force: true }).catch(cleaning => console.warn(`净室实验：摘要缓存暂存文件清理失败（${staged}）：${cleaning.message}`));
    }
    return sha256;
  } finally {
    await file.close();
  }
}

// The reason of a refusal (exit 126): the one JSON line the entry writes before the session, if it could be read.
const refusal = stderr => {
  try { return JSON.parse(stderr.split('\n')[0]); } catch { return null; }
};

// Why the entry ended as it did (126: refused before the session; 125: failed after it), or null for an agy that ended well.
export function cleanroomFailure({ code, signal }, stderr) {
  if (code === 0) return null;
  if (code === 126) {
    const { refused, capability, message } = refusal(stderr) ?? {};
    return `净室入口拒绝启动${refused ? `：${refused}` : ''}${capability ? `（${capability}）` : ''}${message ? `：${message}` : ''}`;
  }
  if (code === 125) return `净室会话失败：${stderr.split('\n').findLast(line => line.startsWith('layer:')) ?? '退出码 125'}`;
  return `净室会话异常结束：${code === null ? signal : `退出码 ${code}`}`;
}

// agy started by the entry for `run` (its `cleanroom` settings), its stdio being agy's. A setting missing, or an entry that cannot be
// started, fails the launch; nothing else is started instead.
export async function launchCleanroom(run, agy) {
  const { layer, relay, cache } = run.cleanroom;
  const refused = await layerRefusal(run.cleanroom);
  if (refused) throw new Error(`净室入口 layer 不可启动：${refused}`);
  if (!relay) throw new Error('净室实验没有设置模型中继');
  const names = [...run.workspaceTools, ...[...run.mcpTools].flatMap(([server, tools]) => tools.map(tool => merged(server, tool)))];
  const twice = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
  if (twice.length) throw new Error(`合并后的 MCP 工具名重复：${twice.join('、')}`);
  const sha256 = await agyDigest(agy, cache);
  await gateVerified(agy, sha256);
  const parent = await privateDirectory(join(run.directory, 'cleanroom'));
  const session = randomUUID(), home = join(parent, session);
  // A socket path is short (104 bytes on macOS): the endpoint's is in a private directory of its own under the temporary one.
  const sockets = await mkdtemp(join(tmpdir(), 'agy-mcp-'));
  let endpoint;
  run.home = home;
  run.stderr = '';
  // Nothing the entry makes under `parent` is removed here, however it ended: it cleans its session up itself, and what one killed
  // leaves (a HOME, an audit) is collected by age by the operators.
  run.dispose = async () => {
    endpoint?.close();
    await rm(sockets, { recursive: true, force: true });
  };
  endpoint = await serveMcp(run, join(sockets, 'mcp.sock'));
  run.signal.throwIfAborted();
  const child = spawn(layer, ['agy-cleanroom', '-agy', agy, '-sha256', sha256, '-session', session, '-home-parent', parent,
    '-model-relay', relay, '-mcp-socket', endpoint.path], { cwd: parent, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: {} });
  run.child = child;
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', text => { run.stderr = (run.stderr + text).slice(-64 * 1024); });
  // Why the entry ended, if it failed (`run.failure`): a wait for the tools ends with it at once, and what agy was asked and did not
  // answer is answered with it (openRun). An entry that ended by itself before the session was opened has failed, with whatever exit
  // code (0 too).
  const ended = (code, signal) => {
    run.failure = cleanroomFailure({ code, signal }, run.stderr) ?? (code === 0 && !run.selected && !run.signal.aborted ? EXITED_UNREADY : null);
    if (run.failure) failTools(run, run.failure);
  };
  // Its exit already stops any opening from being let go as ready: a process of its own may hold its stderr open long after, and
  // its close (the stderr whole) is what tells the reason.
  child.once('exit', (code, signal) => {
    ended(code, signal);
    run.over.resolve();
  });
  run.closed = new Promise(resolve => child.once('close', (code, signal) => {
    ended(code, signal);
    resolve({ code, signal });
  }));
  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('spawn', resolve);
  }).catch(error => { throw new Error(`净室入口 layer 不可用：${error.code ?? error.message}`); });
}

// The entry asked to end as its launcher stops: its input closed (agy's EOF), then SIGTERM, each given GRACE_MS to wind the session
// up in (its HOME removed, its audit ended); only then is it killed. One whose input is already gone (`gone`, a write to it gave EPIPE)
// has no EOF to wait on: it is sent SIGTERM at once. Its process exited, or the kill sent: what was asked of it is settled (`run.over`).
// Its stderr closing, which a process of its own may hold open, is waited for by neither.
export async function stopCleanroom(run, gone = false) {
  const { child } = run;
  if (!child?.pid) return;
  child.stdin.end();
  for (const [target, signal] of [[child.pid, 'SIGTERM'], [-child.pid, 'SIGKILL']]) {
    if (await Promise.race([run.closed.then(() => true), run.over.promise.then(() => true), delay(gone && signal === 'SIGTERM' ? 0 : GRACE_MS, false, { ref: false })])) return;
    try { process.kill(target, signal); } catch {}
  }
  run.over.resolve();
}

// The run's tools will not be listed to agy (a wait for them, as an opening's, fails at once); once they have been, nothing changes.
// An opening that fails on it ends the Core entry once answered (`toolsFailed`, friend-runtime.mjs): it is started again.
function failTools(run, reason) {
  run.toolsFailed = true;
  run.toolListSent.promise.catch(() => {});
  run.toolListSent.reject(new Error(reason));
}

// The guest's one MCP server (`coda`, Streamable HTTP), served on a Unix socket: every source agy would have had as a server of its
// own is listed here, the workspace's tools as they are and a named source's under `<name>__`, as the controller lists them and only
// those granted to the run. A call goes to its source on the session it was listed in; the controller rules on each as before.
export async function serveMcp(run, path) {
  let routes = new Map();
  const list = async () => {
    const sources = [[undefined, run.workspaceTools], ...run.mcpTools].filter(([, granted]) => granted.length);
    const routes = new Map(), tools = [], delivered = new Map(), finished = new Set();
    for (const [server, granted] of sources) {
      const session = {}, service = server ?? 'workspace';
      await run.discover(server, session);
      delivered.set(service, new Set());
      for (const tool of session.tools.filter(tool => granted.includes(tool.name))) {
        const name = merged(server, tool.name);
        routes.set(name, { server, name: tool.name, headers: session.headers });
        tools.push({ ...tool, name });
        delivered.get(service).add(tool.name);
      }
      finished.add(service);
    }
    return { tools, routes, whole: listedWhole(run, delivered, finished) };
  };
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/mcp') return response.writeHead(405).end();
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    let message;
    try {
      let size = 0;
      const parts = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BYTES) return response.writeHead(413).end();
        parts.push(chunk);
      }
      message = JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch { return response.writeHead(400).end(); }
    if (message?.id === undefined) return response.writeHead(202).end();
    const answer = result => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...rpc, id: message.id, ...result }));
    try {
      if (message.method === 'initialize') {
        return answer({ result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} },
          serverInfo: { name: 'coda', version: '1' } } });
      }
      if (message.method === 'tools/list') {
        // A source the controller refuses or fails to list, or a granted tool it no longer lists, fails the run's tools (an opening
        // waiting for them fails at once); the routes of the tools agy was given stay as they were.
        const listing = await list().catch(() => null);
        if (!listing?.whole) {
          failTools(run, UNLISTED);
          return answer({ error: { code: -32603, message: UNLISTED } });
        }
        // What agy has been given, its answer written whole, is what the run counts as listed and routes by: a listing it drops
        // before then changes nothing.
        response.once('finish', () => {
          routes = listing.routes;
          run.toolListSent.resolve();
        });
        return answer({ result: { tools: listing.tools } });
      }
      if (message.method !== 'tools/call') return answer({ error: { code: -32601, message: 'Method not found' } });
      const route = routes.get(message.params?.name);
      if (!route) return answer({ error: { code: -32602, message: '工具不在允许范围内' } });
      const body = JSON.stringify({ ...message, params: { ...message.params, name: route.name } });
      const result = await run.forward(JSON.stringify({ method: 'POST', headers: route.headers, body, ...(route.server ? { server: route.server } : {}) }), stop.signal);
      const incoming = Object.fromEntries(['content-type'].filter(name => typeof result.headers?.[name] === 'string').map(name => [name, result.headers[name]]));
      response.writeHead(result.status, incoming).end(result.body);
    } catch {
      if (!response.headersSent) answer({ error: { code: -32603, message: '主控 MCP 当前不可用' } });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  return { path, server, close() { server.closeAllConnections(); server.close(); } };
}

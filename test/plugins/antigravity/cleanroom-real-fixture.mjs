// The offline fixture of the clean room's acceptance on a Mac with HVF (cleanroom-real.test.mjs) and of the release gate's
// comparison (scripts/antigravity-cleanroom-gate.mjs): a fake Gemini upstream, a fake Core MCP granting one tool, and the Core
// isolated entry run as Core runs it. No real model, account, token or keychain is used.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ENTRY = fileURLToPath(new URL('../../../plugins/antigravity/agent/isolated-entry.mjs', import.meta.url));
// The Core isolated entry with the experiment off, launching agy as it does now, on the fake model (cleanroom-bench-entry.mjs).
export const SEALED_ENTRY = fileURLToPath(new URL('cleanroom-bench-entry.mjs', import.meta.url));
// The one tool Core grants: a workspace tool, which the clean room's one server lists under its own name.
export const TOOL = { name: 'workspace__granted_echo', description: 'Echo the text back.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };
// A root tool Core lists beside it that is no workspace tool, so never offered to agy.
export const UNOFFERED = { name: 'remote_exec', description: 'Not for the session.', inputSchema: { type: 'object', properties: {} } };
// What agy 1.5.20 declares to the model in the clean room (its preset has `tools: []`): the registered meta tools, empty shells
// with nothing behind them, and nothing else. MCP tools come through call_mcp_tool, listed by name in the system instruction.
export const DECLARED = new Set(['call_mcp_tool', 'list_resources', 'read_resource', 'manage_task']);
// The format example agy puts before its listing of MCP servers and tools.
const MCP_FORMAT = '\n# <serverName>\nEager:\n<toolName>\nLazy:\n<toolName>\n';
const CALL = /CALL (\S+) (\{.*\})/s;

const text = parts => (parts ?? []).map(part => part.text ?? '').join('');
export const systemText = body => text(body.systemInstruction?.parts);
export const declared = body => (body.tools ?? []).flatMap(group => group.functionDeclarations ?? []).map(tool => tool.name);

// The fake Gemini upstream, keeping every request body: a request whose last turn is a function's result is answered "DONE", one
// that offers tools and asks `CALL <function> <JSON arguments>` with that call, any other with "OK". It answers on a Unix socket
// (`relay`, the clean room's model relay) and on loopback (`url`, the base URL of an agy started on the host).
export async function fakeModel(relay) {
  const bodies = [];
  const handler = async (request, response) => {
    const body = JSON.parse(await new Response(request).text());
    bodies.push(body);
    const parts = body.contents?.at(-1)?.parts ?? [];
    const call = CALL.exec(text(parts));
    const part = parts.some(item => item.functionResponse) ? { text: 'DONE' }
      : call && declared(body).length ? { functionCall: { name: call[1], args: JSON.parse(call[2]) } } : { text: 'OK' };
    const answer = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
  };
  const servers = [createServer(handler), createServer(handler)];
  const close = () => { for (const server of servers) { server.closeAllConnections(); server.close(); } };
  servers[0].listen(relay);
  servers[1].listen(0, '127.0.0.1');
  // One that cannot listen leaves no other listening: those that did are closed before the failure is thrown.
  const settled = await Promise.allSettled(servers.map(server => once(server, 'listening')));
  const failed = settled.find(result => result.status === 'rejected');
  if (failed) {
    close();
    throw failed.reason;
  }
  return { bodies, url: `http://127.0.0.1:${servers[1].address().port}`, close };
}

// The process groups of the clean room entries (`layer agy-cleanroom`) started under each directory, as `registerLayers` found them: a
// Map of the directory to a Set of their PGIDs. An adapter killed or stuck leaves its Layer running in a group of its own, out of reach
// of a signal to the adapter's.
export const layerGroups = () => new Map();

// Registers the groups of the entries whose HOME parent is under `directory`, while their leaders (whose command line says so) run: the
// members of a group have no such command line, and are found by the group afterwards. Asked without blocking, for the sake of the
// timing of the cycles that run beside it.
export async function registerLayers(groups, directory) {
  const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pid=,pgid=,command='], { maxBuffer: 64 * 1024 * 1024 });
  for (const line of stdout.split('\n')) {
    const found = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (found && found[3].includes(' agy-cleanroom ') && found[3].includes(` -home-parent ${directory}`)) {
      if (!groups.has(directory)) groups.set(directory, new Set());
      groups.get(directory).add(Number(found[2]));
    }
  }
}

// Ends the registered groups (those of `directory`, or all) with SIGKILL, whether or not their leaders are still there, and forgets them.
// A group with no live process left is no error (macOS says EPERM of one whose members are all zombies).
export function reapLayers(groups, directory) {
  for (const [key, pgids] of [...groups]) {
    if (directory !== undefined && key !== directory) continue;
    for (const pgid of pgids) {
      try { process.kill(-pgid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error; }
    }
    groups.delete(key);
  }
}

// `work`, then every one of `steps` however `work` and the steps before went: the first failure of all, `work`'s if it failed, is the
// one thrown; the value of `work` is returned otherwise.
export async function cleaned(work, ...steps) {
  const outcome = await work().then(value => ({ value }), error => ({ error }));
  for (const step of steps) await Promise.resolve().then(step).catch(error => { if (!('error' in outcome)) outcome.error = error; });
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

// Core's MCP callback (CODA_ISOLATED_MCP) for the session: its root lists TOOL and UNOFFERED, and rules on each call as Core does.
// `handled` is the text of every call that reached the tool's handler; `called` the name of every tools/call Core was asked; after
// revoke() Core neither lists TOOL nor lets a call of it through.
export async function fakeCore() {
  const handled = [], called = [];
  let granted = true;
  const server = createServer(async (request, response) => {
    const message = JSON.parse(await new Response(request).text());
    if (message.id === undefined) return response.writeHead(202).end();
    let answer = { error: { code: -32601, message: 'Method not found' } };
    if (message.method === 'initialize')
      answer = { result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'core', version: '1' } } };
    if (message.method === 'tools/list') answer = { result: { tools: granted ? [TOOL, UNOFFERED] : [UNOFFERED] } };
    if (message.method === 'tools/call') {
      called.push(message.params.name);
      if (granted && message.params.name === TOOL.name) {
        handled.push(message.params.arguments?.text);
        answer = { result: { content: [{ type: 'text', text: `echo:${message.params.arguments?.text}` }] } };
      } else answer = { error: { code: -32602, message: 'tool not granted' } };
    }
    response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'core-session' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { handled, called, url: `http://127.0.0.1:${server.address().port}/callback`, revoke() { granted = false; },
    close() { server.closeAllConnections(); server.close(); } };
}

// One adapter process, as Core starts it (`entry`, ENTRY by default), with `env` added; `wrap` is a command run before node (for
// /usr/bin/time). Its messages are one JSON a line: request() is the whole answer to one, `notes` every notification with the
// time it came (`at`, ms since the spawn, as `spawned`). It runs in a process group of its own, the wrapper's, so that stopping it
// stops the wrapper and the adapter under it together.
export function adapter(env, { entry = ENTRY, wrap = [] } = {}) {
  const child = spawn(wrap[0] ?? process.execPath, [...wrap.slice(1), ...wrap.length ? [process.execPath] : [], entry],
    { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const spawned = performance.now(), pending = new Map(), notes = [];
  let stderr = '', rest = '', id = 0;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.id !== undefined && !message.method && pending.has(message.id)) pending.get(message.id)(message);
      else notes.push({ at: performance.now() - spawned, message });
    }
  });
  let ended = false;
  const exited = once(child, 'close').then(([code, signal]) => { ended = true; return { code, signal, stderr }; });
  // Whether it ended within `ms`.
  const within = ms => Promise.race([exited.then(() => true), delay(ms, false, { ref: false })]);
  const signal = name => {
    try { process.kill(-child.pid, name); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  // Ended however it is: its input closed, then SIGTERM to its group (which the adapter answers by stopping its agy), SIGKILL to it
  // `graceMs` later; waited for.
  const stop = async (graceMs = 5_000) => {
    child.stdin.end();
    if (!ended) signal('SIGTERM');
    if (!await within(graceMs)) signal('SIGKILL');
    return exited;
  };
  // What is still asked when it has exited fails then, not at its time limit.
  void exited.then(({ code, signal }) => { for (const answer of pending.values()) answer(null, new Error(`adapter exited (${code ?? signal})`)); });
  return {
    child, notes, exited, stderr: () => stderr,
    // The whole answer, `{ result }` or `{ error }`, within `ms`; `at` is when it came (ms since the spawn).
    request(method, params, ms = 120_000) {
      const key = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(key); reject(new Error(`${method} not answered within ${ms} ms`)); }, ms);
        pending.set(key, (message, error) => {
          clearTimeout(timer);
          pending.delete(key);
          if (error) reject(error);
          else resolve({ ...message, at: performance.now() - spawned });
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n');
      });
    },
    // Asked to end as Core does (its input closed), and waited for `ms`; past it, stopped and failed.
    async close(ms = 30_000, graceMs) {
      child.stdin.end();
      if (await within(ms)) return exited;
      await stop(graceMs);
      throw new Error(`adapter not ended within ${ms} ms of its input closing: ${stderr.slice(-2000)}`);
    },
    stop,
  };
}

export const initialize = { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: { friendMcpNames: ['workspace'] } } };
export const sessionNew = instructions => ({ cwd: '/no-project', mcpServers: [],
  systemPrompt: { mode: 'append', content: [{ type: 'text', text: instructions }] } });
export const prompt = (sessionId, words) => ({ sessionId, prompt: [{ type: 'text', text: words }] });

// The MCP servers and tools agy lists in a system instruction, as words, or null before it lists any. The block is taken by its
// tags: one closed block, its format example and then the listing; a second, an unclosed or a malformed block throws.
export function mcpListing(system) {
  const blocks = [...system.matchAll(/<mcp_servers>(.*?)<\/mcp_servers>/gs)].map(match => match[1]);
  const opens = system.split('<mcp_servers>').length - 1, closes = system.split('</mcp_servers>').length - 1;
  if (opens !== closes || opens !== blocks.length || blocks.length > 1)
    throw new Error(`${opens} <mcp_servers>, ${closes} </mcp_servers>, ${blocks.length} blocks`);
  if (!blocks.length) return null;
  const parts = blocks[0].split('```');
  if (parts.length !== 3 || parts[1] !== MCP_FORMAT) throw new Error(`malformed <mcp_servers> block: ${JSON.stringify(blocks[0])}`);
  return parts[2].split(/\s+/).filter(Boolean);
}

// Every request, with `tools` or without, is checked whole: its `tools` are groups of function declarations alone, each declaring
// only DECLARED (any other group or key, as Gemini's built-in `googleSearch`, is a tool too), and its every listing of MCP tools is
// the one server `coda` with the one tool granted; anything else throws. Returns the names declared and how many requests listed
// the tool.
export function checkOffer(bodies) {
  const names = new Set();
  let listed = 0;
  for (const body of bodies) {
    if (body.tools !== undefined && !Array.isArray(body.tools)) throw new Error(`tools that are not a list: ${JSON.stringify(body.tools)}`);
    for (const group of body.tools ?? []) {
      if (JSON.stringify(Object.keys(group ?? {})) !== '["functionDeclarations"]' || !Array.isArray(group.functionDeclarations))
        throw new Error(`a tool group not registered was offered to the model: ${JSON.stringify(group)}`);
      for (const { name } of group.functionDeclarations) {
        if (!DECLARED.has(name)) throw new Error(`a tool not registered was offered to the model: ${name}`);
        names.add(name);
      }
    }
    const listing = mcpListing(systemText(body));
    if (listing === null) continue;
    if (JSON.stringify(listing) !== JSON.stringify(['#', 'coda', 'Lazy:', TOOL.name])) throw new Error(`MCP listing ${JSON.stringify(listing)}`);
    listed++;
  }
  if (!names.has('call_mcp_tool') || !listed) throw new Error(`no MCP tool offered: ${[...names]}, ${listed} listings`);
  return { declared: [...names].sort(), listed };
}

// Stands in for `layer agy-cleanroom`: `<mode> <record file>` come first, then the entry's own arguments.
// ok: makes the session's HOME and audit directories (its audit starting with `start`), answers ACP as agy would and, opening a session,
// talks to the MCP endpoint on `-mcp-socket` as agy does, writing what it saw to the record file. On EOF (exit 0) or SIGTERM (exit 125)
// it winds the session up as the entry does: `home-cleanup` audited, the HOME removed, `end` audited. SIGKILL leaves both as they were.
// refuse: leaves its HOME and audit directories (a cleanup that failed) and exits 126 with one JSON line.
// exists: refuses as `session-exists`, its HOME standing for one that was there before the call (another session's `owner` file in it).
// killed: as ok, but dies by SIGKILL once asked to open a session, its HOME and audit left behind.
// fail-open, fail-prompt: as ok, but exit 125 with a `layer: …` line once asked to open a session, or for a prompt.
// fail-unlisted: as ok, but answers an opening at once, before listing the tools, then exits 125.
// exit-unlisted: as fail-unlisted, but exits 0.
// exit-held: as ok, but exits 0 as soon as it has answered an opening (the tools listed), while a process of its own it leaves running
// holds its stderr open for a while: the entry is exited long before it is closed.
// close-stdin: as ok, but closes its own input once it has answered an opening, and goes on running (SIGTERM ends it as in ok).
// close-stdin-held: as close-stdin, with a process of its own, left running for 5 s, that holds its stderr open.
// refresh: as ok, but lists the tools again and calls one after the first listing, before answering the opening.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [mode, recordFile, command, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i += 2) flags[rest[i]] = rest[i + 1];
const home = join(flags['-home-parent'], flags['-session']), audit = home + '.audit';
const record = { command, flags, env: Object.keys(process.env).filter(key => !['PWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING'].includes(key)),
  sha256: createHash('sha256').update(readFileSync(flags['-agy'])).digest('hex') };
// Whole, for a test that reads it at any time.
const save = () => { writeFileSync(recordFile + '.new', JSON.stringify(record)); renameSync(recordFile + '.new', recordFile); };
mkdirSync(home, { mode: 0o700 });
mkdirSync(audit, { mode: 0o700 });
save();
if (mode === 'refuse' || mode === 'exists') {
  if (mode === 'exists') writeFileSync(join(home, 'owner'), 'another session');
  process.stderr.write(JSON.stringify(mode === 'exists' ? { refused: 'session-exists', message: 'already there' }
    : { refused: 'digest-mismatch', message: 'agy changed' }) + '\n');
  process.exit(126);
}
mkdirSync(join(audit, 'session'), { mode: 0o700 });
const log = type => appendFileSync(join(audit, 'session', 'audit.jsonl'), JSON.stringify({ type }) + '\n');
log('start');
const windUp = code => {
  log('home-cleanup');
  rmSync(home, { recursive: true, force: true });
  log('end');
  process.exit(code);
};
process.once('SIGTERM', () => windUp(125));
const fail = () => {
  process.stderr.write('layer: guest load failed\n');
  process.exit(125);
};

const mcp = (method, path, body) => new Promise((resolve, reject) => {
  const req = request({ socketPath: flags['-mcp-socket'], method, path, headers: { host: 'mcp.layer.test:8081', 'content-type': 'application/json' } }, response => {
    let text = '';
    response.on('data', chunk => { text += chunk; });
    response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
  });
  req.on('error', reject);
  req.end(body === undefined ? undefined : JSON.stringify(body));
});
const rpc = (id, method, params) => mcp('POST', '/mcp', { jsonrpc: '2.0', id, method, params });
const write = message => process.stdout.write(JSON.stringify(message) + '\n');

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    write({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {
      // As agy 1.5.20 declares them: every capability twice, the second time in snake case.
      loadSession: true, load_session: true, sessionCapabilities: { close: {}, load: {}, list: {} }, session_capabilities: { resume: {}, close: {}, load: {}, list: {} } } } });
  } else if (message.method === 'session/new') {
    if (mode === 'fail-open') fail();
    if (mode === 'killed') process.kill(process.pid, 'SIGKILL');
    if (mode === 'fail-unlisted') {
      write({ jsonrpc: '2.0', id: message.id, result: { sessionId: randomUUID() } });
      fail();
    }
    if (mode === 'exit-unlisted') {
      write({ jsonrpc: '2.0', id: message.id, result: { sessionId: randomUUID() } });
      process.exit(0);
    }
    record.sessionNew = message.params;
    record.wellKnown = (await mcp('GET', '/.well-known/oauth-protected-resource/mcp')).status;
    record.initialize = (await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agy', version: '1' } })).body;
    record.notice = (await mcp('POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status;
    const listed = (await rpc(2, 'tools/list', {})).body;
    record.tools = listed.result?.tools.map(tool => tool.name) ?? listed.error;
    record.calls = [];
    if (listed.result) for (const name of [...record.tools, 'remote_exec']) record.calls.push((await rpc(3, 'tools/call', { name, arguments: {} })).body);
    if (mode === 'refresh') {
      record.refresh = (await rpc(4, 'tools/list', {})).body;
      record.after = (await rpc(5, 'tools/call', { name: 'coda__workflow_task', arguments: {} })).body;
    }
    save();
    if (mode === 'exit-held') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: randomUUID() } }) + '\n', () => {
        spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { detached: true, stdio: ['ignore', 'ignore', 2] }).unref();
        process.exit(0);
      });
      await new Promise(() => {});
    }
    write({ jsonrpc: '2.0', id: message.id, result: { sessionId: randomUUID() } });
    if (mode === 'close-stdin' || mode === 'close-stdin-held') {
      if (mode === 'close-stdin-held') spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { detached: true, stdio: ['ignore', 'ignore', 2] }).unref();
      closeSync(0);
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    }
  } else if (message.method === 'session/prompt') {
    if (mode === 'fail-prompt') fail();
    write({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
  } else if (message.id !== undefined) write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
}
windUp(0);

// A stand-in for agy in one Layer of a connection (layer-snapshot.test.mjs, the generations): `good` answers every request (a
// prompt with the text `reply from <name>`), `die` exits at its first request without answering, `refuse-resume` refuses
// session/resume, `mute` answers nothing. `_test/exit` (as a save makes a Layer go) has it exit at once while its standard
// output stays open `lingerMs` longer, held by a process it leaves behind.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const [mode, name] = process.argv.slice(2);
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === '_test/exit') {
    spawn('/bin/sleep', [String(params.lingerMs / 1000)], { stdio: ['ignore', 'inherit', 'ignore'], detached: true }).unref();
    process.exit(0);
  }
  if (mode === 'die') process.exit(0);
  if (mode === 'mute' || id === undefined) return;
  if (method === 'session/resume' && mode === 'refuse-resume') return write({ id, error: { code: -32603, message: 'resume refused' } });
  if (method === 'session/prompt') {
    write({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply from ${name}` } } } });
    return write({ id, result: { stopReason: 'end_turn' } });
  }
  write({ id, result: method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } : method === 'session/new' ? { sessionId: randomUUID() } : {} });
});

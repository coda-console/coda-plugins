// A stand-in for a Layer process that saves (layer-snapshot.test.mjs `stalled`), started with the Layer's arguments after its own
// configuration: agy's part over its standard streams (each request answered: a session for session/new, end_turn for a
// prompt), and a control socket at its -control path answering each op as `answers` says ({ ms, answer }: that answer after ms;
// null: never). Like a paused Layer, once asked to pause it no longer ends at the end of its input, and it ignores SIGTERM: only
// SIGKILL ends it then. Each op and signal is logged with its time.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const [given, ...args] = process.argv.slice(2);
const { log, answers } = JSON.parse(given);
const mark = what => appendFileSync(log, JSON.stringify({ ...what, at: Date.now() }) + '\n');
let paused = false;
process.on('SIGTERM', () => mark({ signal: 'SIGTERM' }));
createServer(socket => {
  createInterface({ input: socket }).on('line', line => {
    const { op } = JSON.parse(line);
    mark({ op });
    paused ||= op === 'pause';
    const answer = answers[op];
    if (answer) setTimeout(() => socket.write(JSON.stringify(answer.answer) + '\n'), answer.ms);
  });
  socket.on('error', () => {});
}).listen(args[args.indexOf('-control') + 1]);
const result = { initialize: { protocolVersion: 1, agentCapabilities: {} }, 'session/new': { sessionId: randomUUID() }, 'session/prompt': { stopReason: 'end_turn' } };
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: result[method] ?? {} }) + '\n');
}).on('close', () => { if (!paused) process.exit(0); });

// A stand-in for a Layer process that saves (layer-snapshot.test.mjs `standIn`), run by the executable that test pins as the Layer
// artifact, which puts its configuration before the Layer's arguments: it makes its -state directory as the Layer begins a
// session, then agy's part over its standard streams (each request answered: a session for session/new, end_turn for a prompt),
// and a control socket at its -control path answering each op as `answers` says ({ ms, answer }: that answer after ms; null:
// never); a dump answered ok has it exit as suspended (75), as the Layer does. Like a paused Layer, once asked to pause it no longer
// ends at the end of its input, and it ignores SIGTERM: only SIGKILL ends it then. From its `stuck`th start in the log on (as a cold
// wake starts it), it is a Layer stuck before its guest reads anything: it never reads its standard input, and ends at SIGTERM (125)
// as the Layer does; what the adapter wrote to it is seen, unread, as the bytes waiting in the pipe (`stdin`, from fstat, which on
// macOS counts them). Each start, op, signal and the first bytes waiting are logged with their time.
import { appendFileSync, existsSync, fstatSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const [given, ...args] = process.argv.slice(2);
const { log, answers, stuck } = JSON.parse(given);
const mark = what => appendFileSync(log, JSON.stringify({ ...what, at: Date.now() }) + '\n');
const starts = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(line => line.includes('"start"')).length : 0;
mark({ start: starts + 1 });
mkdirSync(args[args.indexOf('-state') + 1]);
const stopped = stuck && starts + 1 >= stuck;
let paused = false;
process.on('SIGTERM', () => {
  mark({ signal: 'SIGTERM' });
  if (stopped) process.exit(125);
});
createServer(socket => {
  createInterface({ input: socket }).on('line', line => {
    const { op } = JSON.parse(line);
    mark({ op });
    paused ||= op === 'pause';
    const answer = answers[op];
    if (answer) setTimeout(() => {
      socket.write(JSON.stringify(answer.answer) + '\n');
      if (op === 'dump' && answer.answer.ok) setTimeout(() => process.exit(75), 50);
    }, answer.ms);
  });
  socket.on('error', () => {});
}).listen(args[args.indexOf('-control') + 1]);
const result = { initialize: { protocolVersion: 1, agentCapabilities: {} }, 'session/new': { sessionId: randomUUID() }, 'session/prompt': { stopReason: 'end_turn' } };
if (stopped) {
  const waiting = setInterval(() => {
    const { size } = fstatSync(0);
    if (!size) return;
    clearInterval(waiting);
    mark({ stdin: size });
  }, 10);
} else createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: result[method] ?? {} }) + '\n');
}).on('close', () => { if (!paused) process.exit(0); });

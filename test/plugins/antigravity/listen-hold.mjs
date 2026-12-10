// Preloaded into the Core entry: the first listen (its loopback's, in openRun) is held, a line on stderr saying so, until the
// entry is sent SIGTERM; then it goes on, after the entry's own handler has stopped it.
import { Server } from 'node:net';

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  Server.prototype.listen = listen;
  // Held, nothing else keeps the process up as a listen in progress would.
  const alive = setInterval(() => {}, 1000);
  process.once('SIGTERM', () => setImmediate(() => { clearInterval(alive); listen.apply(this, args); }));
  process.stderr.write('listen-held\n');
  return this;
};

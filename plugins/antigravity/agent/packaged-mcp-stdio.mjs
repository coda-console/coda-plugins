// agy starts this relay from its private MCP config. Only the parent has the host token.
import { connect } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { emit } from './mcp-stdio.mjs';

const [port, key] = process.argv.slice(2);
const socket = connect({ port: Number(port), host: '127.0.0.1' });
try {
  await once(socket, 'connect');
  socket.write(JSON.stringify({ key }) + '\n');
  // Forward whole lines so the private acknowledgement cannot split an agy request.
  createInterface({ input: process.stdin }).on('line', line => socket.write(line + '\n')).on('close', () => socket.end());
  for await (const line of createInterface({ input: socket })) {
    const frame = JSON.parse(line);
    if (frame.flush && !frame.jsonrpc) socket.write(JSON.stringify({ flushed: frame.flush }) + '\n');
    else if (!await emit(frame)) break;
  }
} finally {
  process.stdin.destroy();
  socket.destroy();
}

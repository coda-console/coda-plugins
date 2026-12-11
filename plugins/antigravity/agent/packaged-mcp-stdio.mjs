// agy starts this relay from its private MCP config. Only the parent has the host token.
import { connect } from 'node:net';
import { once } from 'node:events';

const [port, key] = process.argv.slice(2);
const socket = connect({ port: Number(port), host: '127.0.0.1' });
try {
  await once(socket, 'connect');
  socket.write(JSON.stringify({ key }) + '\n');
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  await once(socket, 'close');
} finally {
  process.stdin.destroy();
  socket.destroy();
}

import { once } from 'node:events';
import { connect, createServer } from 'node:net';

// Schedule propagation once per packet. Only transmission time queues behind earlier bytes.
function forward(source, target, delay, bytesPerSecond) {
  const packet = Math.ceil(bytesPerSecond / 50);
  const pending = [];
  let timer, available = 0;
  function pump() {
    while (pending.length) {
      const { at, data } = pending[0];
      const wait = at - performance.now();
      if (wait > 0) {
        timer = setTimeout(pump, Math.ceil(wait));
        return;
      }
      pending.shift();
      if (data) target.write(data);
      else target.end();
    }
  }
  function queue(data) {
    available = Math.max(available, performance.now() + delay) + (data?.length ?? 0) * 1000 / bytesPerSecond;
    pending.push({ at: available, data });
    if (pending.length === 1) pump();
  }
  source.on('data', chunk => {
    for (let i = 0; i < chunk.length; i += packet) queue(chunk.subarray(i, i + packet));
  });
  source.on('end', () => queue(null));
  target.on('close', () => clearTimeout(timer));
}

export async function tcpProxy(t, url, { upstream = 0, downstream = 0, bytesPerSecond = Infinity } = {}) {
  const active = new Set();
  const port = Number(new URL(url).port);
  const server = createServer({ allowHalfOpen: true }, client => {
    const peer = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    function close() {
      active.delete(close);
      client.destroy();
      peer.destroy();
    }
    active.add(close);
    for (const socket of [client, peer]) socket.on('error', close).on('close', () => {
      if (client.destroyed && peer.destroyed) active.delete(close);
    });
    forward(client, peer, upstream, bytesPerSecond);
    forward(peer, client, downstream, bytesPerSecond);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  function cut() { for (const close of active) close(); }
  t.after(() => { cut(); server.close(); });
  return { url: 'http://127.0.0.1:' + server.address().port, cut };
}

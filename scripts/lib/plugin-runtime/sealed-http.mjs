import { once } from 'node:events';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { zstdDecompressSync } from 'node:zlib';

export const json = (res, value, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
export const sse = (res, events) => res.writeHead(200, { 'content-type': 'text/event-stream' })
  .end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));

export async function readJson(req) {
  const raw = Buffer.from(await new Response(req).arrayBuffer());
  return JSON.parse(req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw);
}

export async function loopback(handle, connect) {
  const errors = [];
  const server = createServer(async (req, res) => {
    try { await handle(req, res, new URL(req.url, 'http://127.0.0.1').pathname); }
    catch (error) {
      if (res.destroyed) return;
      errors.push(error.message);
      res.writeHead(500).end();
    }
  });
  if (connect) server.on('connect', connect);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, errors,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export async function trapProxy() {
  const attempts = [];
  const local = host => ['localhost', '[::1]'].includes(host) || (isIPv4(host) && host.startsWith('127.'));
  function record(method, target, url) {
    if (!local(url.hostname)) attempts.push(`${method} ${url.host || target}`);
  }
  const proxy = await loopback((req, res) => {
    record(req.method, req.url, new URL(req.url, `http://${req.headers.host}`));
    res.writeHead(403).end();
  }, (req, socket) => {
    record('CONNECT', req.url, new URL(`http://${req.url}`));
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  const noProxy = '127.0.0.1,localhost,::1';
  return { ...proxy, attempts, env: {
    HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, ALL_PROXY: proxy.url, NO_PROXY: noProxy,
    http_proxy: proxy.url, https_proxy: proxy.url, all_proxy: proxy.url, no_proxy: noProxy, NODE_USE_ENV_PROXY: '1',
  } };
}

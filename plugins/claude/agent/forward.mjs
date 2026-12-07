import http from 'node:http';
import https from 'node:https';

// Node fetch cuts off response headers at 300s (undici headersTimeout); remote execution may take up to 660s.
export function forwardRequest(url, { method, headers, body, signal }) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const upstream = (target.protocol === 'https:' ? https : http).request(target, { method, headers, signal, timeout: 0 }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({
        status: response.statusCode,
        headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, [].concat(value).join(', ')])),
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    upstream.once('error', reject);
    upstream.end(body);
  });
}

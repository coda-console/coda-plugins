// The launcher side of Layer's virtual credential files (layer-credentials/credential-file@1): a 0700 Unix socket that
// answers one `fetch` per connection with the file sealed to the guest view's one-time X25519 key. The content is
// read only when the guest first opens or stats the file, and is never written to disk.
import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

const MAX_LINE = 4096;

function seal(record, request, data) {
  const client = Buffer.from(request.client, 'base64');
  const peer = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: client.toString('base64url') }, format: 'jwk' });
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const holder = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const shared = diffieHellman({ privateKey, publicKey: peer });
  // Go's json.Marshal of []byte is standard Base64: the same text as here.
  const aad = JSON.stringify(['layer-credentials/credential-file', 1, record, request.id, request.version,
    client.toString('base64'), holder.toString('base64')]);
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), aad, 32));
  shared.fill(0);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  key.fill(0);
  return { protocol: 1, holder: holder.toString('base64'), nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64') };
}

// `grants` maps a record UUID to { id, version, read(signal) → Buffer | string | null }. A fetch that names no grant,
// or whose read fails or finds nothing, is closed without an answer: Layer then fails that file with EIO for the session.
export async function credentialBridge(path, grants, { onFetch = () => {} } = {}) {
  const server = createServer(socket => {
    const stop = new AbortController();
    let line = '';
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => stop.abort());
    socket.setEncoding('utf8').on('data', async chunk => {
      line += chunk;
      if (line.length > MAX_LINE) return socket.destroy();
      if (!line.includes('\n')) return;
      socket.pause();
      let result;
      try {
        const { action, record, request } = JSON.parse(line.slice(0, line.indexOf('\n')));
        const grant = grants.get(record);
        if (action !== 'fetch' || !grant || request?.protocol !== 1 || request.id !== grant.id || request.version !== grant.version)
          throw new Error('unknown credential');
        let data = await grant.read(stop.signal);
        if (!data) throw new Error('credential unavailable');
        data = Buffer.from(data);
        result = seal(record, request, data);
        data.fill(0);
        onFetch({ record, id: grant.id, ok: true });
      } catch {
        onFetch({ ok: false });
        return socket.destroy();
      }
      socket.end(JSON.stringify(result) + '\n');
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  return { path, close: () => new Promise(resolve => server.close(() => resolve())) };
}

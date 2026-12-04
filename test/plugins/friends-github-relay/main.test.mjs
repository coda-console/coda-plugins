import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/friends-github-relay/main.mjs';

const owner = 'local-machine';
const signed = 'https://release-assets.githubusercontent.com/github-production-release-asset/cipher?token=fixture';
const bytes = Buffer.from('ciphertext only');
const request = (body, repository) => new Request('http://adapter', { method: 'POST', body,
  headers: repository ? { 'x-coda-workspace-repository': repository } : {} });
const context = plugin => ({ caller: { plugin, machine: owner }, signal: new AbortController().signal });

async function host(t, { repository = 'example/private', privateRepo = true, push = true, failUpload = false, failAuth = false, failDeleteOnce = false } = {}) {
  const handlers = new Map(), calls = [];
  let available;
  const coda = {
    settings: { get: async () => ({ 'friends-github-relay.repository': repository }), onChange: () => ({ dispose() {} }) },
    put: async (_ref, { status }) => { available = status.available; return { owner }; },
    stream: async (_kind, name, fn) => { handlers.set(name, fn); return { dispose() {} }; },
    async spawn(cmd, args) {
      assert.equal(cmd, 'gh');
      calls.push(args);
      let stdout = '', stderr = '', code = 0;
      if (args[0] === 'release') {
        assert.deepEqual(await readFile(args[3]), bytes);
        code = failUpload ? 1 : 0;
      } else if (args.includes('DELETE')) {
        assert.equal(args[3], 'repos/example/private/releases/7');
        if (failDeleteOnce && calls.filter(call => call.includes('DELETE')).length === 1) code = 1;
      } else if (args.includes('POST')) {
        assert.ok(args.includes('draft=true'));
        stdout = JSON.stringify({ id: 7, draft: true });
      } else if (args.some(arg => arg.endsWith('/releases/7/assets'))) {
        stdout = JSON.stringify({ id: 11, size: bytes.length });
      } else if (args.includes('HEAD')) {
        stderr = '< Location: ' + signed + '\n';
      } else {
        code = failAuth ? 1 : 0;
        stdout = JSON.stringify({ private: privateRepo, push });
      }
      return { stdout: Readable.from([Buffer.from(stdout)]), stderr: Readable.from([Buffer.from(stderr)]), exited: Promise.resolve({ code }), kill() {} };
    },
  };
  await activate(coda);
  t.after(deactivate);
  // Older borrowing gateways use this bit to decide if put can run without a repository hint.
  assert.equal(available, Boolean(repository));
  return { calls, put: handlers.get('put'), drop: handlers.get('drop') };
}

test('relay uploads ciphertext to a private draft and removes it after delivery', async t => {
  const { put, drop, calls } = await host(t);
  const unauthorized = await put(request(bytes), context('another-plugin'));
  assert.equal(unauthorized.status, 403);
  assert.equal(calls.length, 0);
  const response = await put(request(bytes, 'another/candidate'), context('friends'));
  assert.equal(response.status, 200);
  assert.equal(calls[0][1], 'repos/example/private');
  const { id, url } = await response.json();
  assert.equal(url, signed);
  assert.equal((await drop(request(JSON.stringify({ id })), context('friends'))).status, 204);
  assert.equal(calls.filter(args => args.includes('DELETE')).length, 1);
});

test('an empty setting uses the local candidate and validates it before creating a draft', async t => {
  const { put, drop, calls } = await host(t, { repository: '' });
  for (const invalid of [undefined, 'https://user:token@github.com/example/private', 'example/private?token=fixture'])
    assert.equal((await put(request(bytes, invalid), context('friends'))).status, 422);
  assert.equal(calls.length, 0);
  const response = await put(request(bytes, 'example/private'), context('friends'));
  assert.equal(response.status, 200);
  assert.equal(calls[0][1], 'repos/example/private');
  const { id } = await response.json();
  assert.equal((await drop(request(JSON.stringify({ id })), context('friends'))).status, 204);
});

for (const [name, options] of [['public', { privateRepo: false }], ['read-only', { push: false }], ['no GitHub login', { failAuth: true }]]) {
  test(`relay permits direct fallback for ${name} before any upload`, async t => {
    const { put, calls } = await host(t, { repository: '', ...options });
    assert.equal((await put(request(bytes, 'example/private'), context('friends'))).status, 422);
    assert.equal(calls.length, 1);
  });
}

test('relay cleans up the draft after upload failure', async t => {
  const { put, calls } = await host(t, { failUpload: true });
  assert.equal((await put(request(bytes), context('friends'))).status, 502);
  assert.equal(calls.filter(args => args.includes('DELETE')).length, 1);
});

test('the cleanup timer retries a failed deletion from an automatically selected repository', async t => {
  let cleanup;
  t.mock.method(globalThis, 'setInterval', callback => { cleanup = callback; return { unref() {} }; });
  const { put, calls } = await host(t, { repository: '', failUpload: true, failDeleteOnce: true });
  assert.equal((await put(request(bytes, 'example/private'), context('friends'))).status, 502);
  assert.equal(calls.filter(args => args.includes('DELETE')).length, 1);
  await cleanup();
  await cleanup();
  assert.equal(calls.filter(args => args.includes('DELETE')).length, 2);
});

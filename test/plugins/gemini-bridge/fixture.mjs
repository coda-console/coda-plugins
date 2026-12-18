import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { json } from 'node:stream/consumers';
import { activate, deactivate } from '../../../plugins/gemini-bridge/main.mjs';
import manifest from '../../../plugins/gemini-bridge/package.json' with { type: 'json' };

const model = 'gemini-web';
const prompt = { model, stream: true, messages: [{ role: 'user', content: '查一下' }] };
const frame = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
const done = 'data: [DONE]\n\n';

async function setup(t, respond, enabled = true) {
  const calls = [];
  const bridge = createServer(async (req, res) => {
    const body = req.method === 'POST' ? await json(req) : undefined;
    calls.push({ path: req.url, headers: req.headers, body });
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: model, owned_by: 'google-web-bridge' }, { id: 'other' }] }));
    } else if (req.url === '/v1/chat/completions') respond(res, body);
    else res.writeHead(404).end();
  });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  const port = bridge.address().port;
  const settings = { 'gemini-bridge.enabled': enabled, 'gemini-bridge.port': port };
  let change, url;
  t.after(async () => {
    await deactivate();
    bridge.close();
    bridge.closeAllConnections();
    assert.equal(change, undefined);
    assert.equal(url, undefined);
  });
  await activate({
    settings: { get: async () => settings, onChange(fn) { change = fn; return { dispose() { change = undefined; } }; } },
    modelServices: { registerLocal(id, entry) {
      assert.equal(id, manifest.contributes.modelProviders[0].id);
      url = entry.url;
      return { dispose() { url = undefined; } };
    } },
  });
  return {
    get url() { return url; }, calls, change: patch => change({ ...settings, ...patch }),
    chat: (body = prompt, signal) => fetch(url + '/chat/completions', {
      method: 'POST', signal, body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder', cookie: 'test=1', 'anthropic-version': 'unused' },
    }),
  };
}

export { model, prompt, frame, done, setup };

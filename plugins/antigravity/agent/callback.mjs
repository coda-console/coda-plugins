// openRun's `forward` over the isolated runtime's MCP callback (CODA_ISOLATED_MCP, Core's loopback entrance): a POST to
// `<callback>/<server>`. Its answer may wait as long as a person takes to approve the call, so it is made with node:http, which
// sets no time limit on a request (fetch ends one whose answer has not begun within 300 s); only `signal` or the request's own
// signal ends it.
import { request } from 'node:http';
import { text } from 'node:stream/consumers';

export const callbackForward = (callback, signal) => (payload, requestSignal) => new Promise((resolve, reject) => {
  const { server, headers, body } = JSON.parse(payload);
  const sent = request(callback + '/' + server, { method: 'POST', headers, signal: AbortSignal.any([signal, requestSignal]) });
  sent.on('error', reject);
  sent.on('response', response => text(response).then(answer => resolve({ status: response.statusCode, headers: response.headers, body: answer }), reject));
  sent.end(body);
});

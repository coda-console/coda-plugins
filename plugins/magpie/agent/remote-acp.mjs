// The lender can publish session events. Requests to the controller must use the separately checked MCP callback.
const events = new Set(['session/update', '_coda/wait', '_coda/unrecognized', '_coda/quota']);

export function acceptRemoteFrame(frame, requests) {
  if (frame?.jsonrpc !== '2.0') return false;
  if ('method' in frame) return !('id' in frame) && events.has(frame.method);
  return requests.delete(frame.id);
}

// ACP can end the turn with just "⚠ Individual quota reached. …"; agy's own error can include the 429 status.
const QUOTA = /^(?:RESOURCE_EXHAUSTED \(code 429\): )?Individual quota reached\.(?: [^\r\n\u2028\u2029]+)?$/;
const SERVER_ERROR = /\b[A-Z_]+ \(code 5\d\d\):/;

function quotaFailure(text, now) {
  const failure = { kind: 'quota_exhausted' };
  const reset = /\bResets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?\.$/.exec(text);
  if (reset) {
    const seconds = Number(reset[1] ?? 0) * 3600 + Number(reset[2] ?? 0) * 60 + Number(reset[3] ?? 0);
    const time = new Date(now + Math.ceil(seconds * 1000));
    if (seconds > 0 && Number.isFinite(time.getTime()) && time.getUTCFullYear() <= 9999) failure.resetAt = time.toISOString();
  }
  return failure;
}

export function failedError(text, { server = SERVER_ERROR.test(text), now = Date.now() } = {}) {
  const unavailable = server || text.trim() === 'NOT_FOUND (code 404): Requested entity was not found.';
  const failure = QUOTA.test(text) ? quotaFailure(text, now) : unavailable ? { kind: 'service_unavailable', input: 'accepted' } : null;
  return { code: -32603, message: text, ...(failure && { data: { _meta: { coda: { failure } } } }) };
}

// agy 1.5.20 may also tell a final upstream error on ACP itself, as one agent_message_chunk "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n"
// followed by `end_turn`, while its transcript has no such step. Only a chunk that is exactly that one line is the notice; text with
// anything else in it is the answer's. The error text without the "⚠ " in front, or null for any other message.
const TERMINAL = /^⚠ ([A-Z][A-Z0-9_]* \(code [45]\d\d\): [^\r\n\u2028\u2029]+)$/;

// Updates that say nothing of a turn's progress, so they do not end the holding of the notice.
export const META_UPDATES = new Set(['usage_update', 'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update']);

// Whether the text `terminalErrorNotice` told is a server error by its own head: a 4xx whose text quotes a "(code 503):" is not.
export const serverNotice = text => /^[A-Z][A-Z0-9_]* \(code 5\d\d\):/.test(text);

// agy tells a dropped upstream connection, which has no status code, as this one sentence; it is an ordinary failure, not a service one:
// retrying it only keeps the session waking up to the same words.
const NETWORK = /^(?:⚠\s*)?(There was a network issue connecting to the server, please try again\.)$/;

export function terminalErrorNotice(message) {
  const update = message?.params?.update;
  if (message?.method !== 'session/update' || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text') return null;
  const text = update.content.text;
  if (typeof text !== 'string') return null;
  const line = text.trim();
  const network = NETWORK.exec(line);
  if (network) return network[1];
  if (line.startsWith('⚠ ') && QUOTA.test(line.slice(2))) return line.slice(2);
  return TERMINAL.exec(line)?.[1] ?? null;
}

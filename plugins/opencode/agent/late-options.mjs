// OpenCode 2 (checked with 2.4.3) waits five seconds at most for its own plugins when a session is opened, and then answers with what it
// has. On a busy machine that is before its config is applied: neither Coda's modes (mode-config.mjs) nor the model services chosen
// (providers.mjs) are in the answer's options, and the full ones follow in a `config_option_update`, mostly within a tenth of a
// second. Coda sets the session's mode and model by the answer, and would fail the turn over what is only late.
//
// So an answer without any of Coda's modes, which every session of this entry is given, is kept back until an update has them, and a
// service's models where services were given, and is then given with the options that update says. What else OpenCode says of that
// session meanwhile comes after it, in the order said. It is not kept longer than `WAIT_MS`: then it goes with the options said last.
import { CODA_MODES } from './modes.mjs';

const OPENS = new Set(['session/new', 'session/load', 'session/resume', 'session/fork']);
export const WAIT_MS = 10_000;

const values = (options, category) => {
  const option = Array.isArray(options) ? options.find(option => option?.category === category) : null;
  return option ? (option.options ?? []).flatMap(choice => choice?.options ?? [choice]).map(choice => String(choice?.value)) : null;
};
// A mode option with none of Coda's modes. One that says no modes at all is nothing to wait for.
const early = options => values(options, 'mode')?.every(mode => !Object.hasOwn(CODA_MODES, mode)) ?? false;

export class LateOptions {
  // `pass(message)`: on to Coda. `providers`: the provider IDs of the services OpenCode was given, filled in before it starts.
  constructor({ pass, providers = [], wait = WAIT_MS }) { Object.assign(this, { pass, providers, wait, opens: new Map(), held: new Map() }); }
  fromCoda(message) { if ('id' in message && OPENS.has(message.method)) this.opens.set(message.id, message.params?.sessionId); }
  fromAgent(message) {
    if ('id' in message && !('method' in message) && this.opens.has(message.id)) {
      const sessionId = message.result?.sessionId ?? this.opens.get(message.id);
      this.opens.delete(message.id);
      if (!sessionId || !early(message.result?.configOptions)) return this.pass(message);
      this.held.set(sessionId, { answer: message, after: [], timer: setTimeout(() => this.release(sessionId), this.wait) });
      return;
    }
    const sessionId = message.params?.sessionId, held = this.held.get(sessionId);
    if (!held) return this.pass(message);
    held.after.push(message);
    const options = message.params.update?.sessionUpdate === 'config_option_update' ? message.params.update.configOptions : null;
    if (!Array.isArray(options)) return;
    held.options = options;
    if (!early(options) && (!this.providers.length || values(options, 'model')?.some(model => this.providers.includes(model.split('/')[0])))) this.release(sessionId);
  }
  release(sessionId) {
    const { answer, after, options, timer } = this.held.get(sessionId);
    clearTimeout(timer); this.held.delete(sessionId);
    this.pass(options ? { ...answer, result: { ...answer.result, configOptions: options } } : answer);
    after.forEach(message => this.pass(message));
  }
}

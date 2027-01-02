// The Codex thread a session is on. Codex binds a thread to the model provider it was started on and refuses to resume it on
// another, so a session that moves to a model service, or back (providers.mjs), goes on in a fork of its thread there: a new
// thread, of a new ID, with all of the history. Coda and codex-acp know the session by the ID it was opened with all the same.
// The one place the two IDs meet is the connection codex-acp asks its app-server on (`connect`): what it asks of the session is
// asked of the thread the session is on, and what that thread says is said of the session.
//
// Codex-acp moves a session by resuming it on an app-server started again. That `thread/resume` is made here what Codex takes:
// a fork where the provider changes, a resume where it does not (one service to another: both are codex-acp's gateway slot).
//   - Which thread a session is on, its provider and its service are kept in the plugin's state, a file a session
//     (`threads/<session>.json`), written only once a session moves: one that never did has no file and is asked as it always was.
//   - The thread left behind is archived, once the file says where the session went, for the user's list of threads to have the
//     session once. It is the session's own ID that is archived first: a session whose file is lost opens there again, taken out
//     of the archive, with its history up to its first move.
//   - A session opens on the thread it is on, on its service. Where that service is no more chosen, or not known (a session Codex
//     itself moved, up to 0.165, whose thread says only the slot), it opens with a stand-in for it that answers nothing, and its
//     next turn moves it to the provider of its model, whichever that is.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { services } from './providers.mjs';
import { usage } from './usage.mjs';

// codex-acp's provider for a service (its `CUSTOM_GATEWAY_PROVIDER_ID`).
const GATEWAY = 'custom-gateway';
const log = text => process.stderr.write(`[codex-agent] ${text}\n`);
const string = value => typeof value === 'string' && value.length > 0;
// The service as codex-acp configures it for a session it moves there, or the stand-in for one that is gone.
const gateway = service => service
  ? { name: 'User-provided gateway', base_url: service.url, wire_api: 'responses', http_headers: { 'X-Client-Feature-ID': 'codex', ...(service.key && { Authorization: `Bearer ${service.key}` }) } }
  : { name: 'Removed model service', base_url: 'http://127.0.0.1:9/v1', wire_api: 'responses' };
// The parameters of a `thread/resume` for a thread on `provider`, whatever codex-acp is set to.
function placed(params, provider, service) {
  const { [GATEWAY]: _, ...others } = params.config?.model_providers ?? {};
  const providers = provider === GATEWAY ? { ...others, [GATEWAY]: gateway(service) } : others;
  const { model_providers, ...config } = params.config ?? {};
  return { ...params, modelProvider: provider, config: Object.keys(providers).length ? { ...config, model_providers: providers } : config };
}

export class CodexThreads {
  // `kept`: what a session's file says (`{ thread, provider, service }`), null for one with none; `providers`: the provider of each
  // thread with no file, as Codex said it; `sessions`: the session of each thread that is not named as its session is; `modes`: the
  // collaboration mode codex-acp set for a session, which a fork does not take with it.
  constructor({ state = null, services, usage }) { Object.assign(this, { state, services, usage }); this.kept = new Map(); this.providers = new Map(); this.sessions = new Map(); this.modes = new Map(); }
  file(sessionId) { return join(this.state, 'threads', `${encodeURIComponent(sessionId)}.json`); }
  at(sessionId) {
    if (this.kept.has(sessionId)) return this.kept.get(sessionId);
    let at = null;
    try {
      const { thread, provider, service } = this.state ? JSON.parse(readFileSync(this.file(sessionId), 'utf8')) : {};
      if (string(thread) && string(provider)) at = { thread, provider, service: string(service) ? service : null };
      else if (this.state) log(`会话 ${sessionId} 的线程记录不完整，不用它`);
    } catch (error) { if (error.code !== 'ENOENT') log(`读不到会话 ${sessionId} 的线程记录：${error.message}`); }
    this.remember(sessionId, at);
    return at;
  }
  remember(sessionId, at) {
    this.kept.set(sessionId, at);
    if (at && at.thread !== sessionId) this.sessions.set(at.thread, sessionId);
  }
  // On disk before anything relies on it: the thread before is archived after.
  keep(sessionId, at) {
    if (this.state) {
      const file = this.file(sessionId), directory = join(this.state, 'threads'), temporary = `${file}.${process.pid}`;
      const synced = (path, flags, write = () => {}) => { const fd = openSync(path, flags, 0o600); try { write(fd); fsyncSync(fd); } finally { closeSync(fd); } };
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      synced(temporary, 'w', fd => writeFileSync(fd, JSON.stringify(at)));
      renameSync(temporary, file);
      synced(directory, 'r');
    }
    this.remember(sessionId, at);
  }

  // The app-server's connection as codex-acp has it.
  connect(connection) {
    const heard = handler => (params, ...rest) => handler(this.said(params), ...rest);
    return Object.assign(Object.create(connection), {
      sendRequest: async (method, params, ...rest) => {
        if (!params) return connection.sendRequest(method);
        if (method === 'thread/resume') return this.said(await this.resume(connection, params));
        const result = await connection.sendRequest(method, this.asked(params), ...rest);
        if (method === 'thread/settings/update' && params.collaborationMode) this.modes.set(params.threadId, params.collaborationMode);
        if (method === 'thread/start' && !params.ephemeral) this.providers.set(result.thread.id, result.modelProvider);
        return this.said(result);
      },
      onUnhandledNotification: handler => connection.onUnhandledNotification(message => { if (!this.left(message.params)) handler({ ...message, params: this.said(message.params) }); }),
      onNotification: (method, handler) => connection.onNotification(method, heard(handler)),
      onRequest: (method, handler) => handler ? connection.onRequest(method, heard(handler))
        : connection.onRequest((name, params, ...rest) => method(name, this.said(params), ...rest)),
    });
  }
  asked(params) {
    const at = string(params.threadId) && this.kept.get(params.threadId);
    return at ? { ...params, threadId: at.thread } : params;
  }
  // Said of the thread the session was opened as, which it has left: nothing of the session's.
  left(params) { const at = this.kept.get(params?.threadId); return !!at && at.thread !== params.threadId; }
  // What Codex says, with each name of the thread the session's: of a notification, a request or an answer, and of an item of it.
  said(value) {
    if (!this.sessions.size || !value || typeof value !== 'object') return value;
    const id = name => this.sessions.get(name) ?? name, renamed = { ...value };
    for (const key of ['threadId', 'reviewThreadId', 'senderThreadId', 'agentThreadId']) if (string(value[key])) renamed[key] = id(value[key]);
    if (Array.isArray(value.receiverThreadIds)) renamed.receiverThreadIds = value.receiverThreadIds.map(id);
    if (value.agentsStates) renamed.agentsStates = Object.fromEntries(Object.entries(value.agentsStates).map(([name, state]) => [id(name), state]));
    if (string(value.thread?.id)) renamed.thread = { ...value.thread, id: id(value.thread.id) };
    for (const key of ['item', 'goal']) if (value[key]) renamed[key] = this.said(value[key]);
    return renamed;
  }

  resume(connection, params) { return this.services.moving === params.threadId ? this.move(connection, params) : this.open(connection, params); }
  // Asks it of a thread, taken out of the archive first where it is there.
  async ask(connection, method, params) {
    try { return await connection.sendRequest(method, params); }
    catch (error) {
      if (!/^session \S+ is archived\b/.test(error.message)) throw error;
      await connection.sendRequest('thread/unarchive', { threadId: params.threadId });
      return connection.sendRequest(method, params);
    }
  }
  // A session opened (`session/load`, `session/resume`): where its file says it is, else as codex-acp asks, and on the provider the
  // thread itself says where Codex refuses that.
  async open(connection, params) {
    const sessionId = params.threadId, at = this.at(sessionId), threadId = at?.thread ?? sessionId;
    const service = at?.provider === GATEWAY ? this.services.services.find(each => each.ref === at.service) : undefined;
    let given = { ...params, threadId }, provider = at && [at.provider, params.modelProvider].includes(GATEWAY) ? at.provider : null, result;
    if (provider) given = placed(given, provider, service);
    try { result = await this.ask(connection, 'thread/resume', given); }
    catch (error) {
      const bound = await connection.sendRequest('thread/read', { threadId }).then(({ thread }) => thread.modelProvider, () => null);
      if (!bound || bound === given.modelProvider || ![bound, given.modelProvider].includes(GATEWAY)) throw error;
      provider = bound;
      result = await this.ask(connection, 'thread/resume', placed(given, bound, service));
    }
    if (provider) this.services.on = provider === GATEWAY ? service?.ref : null;
    this.providers.set(sessionId, result.modelProvider);
    if (!service || provider !== GATEWAY) return result;
    // Its model as the session's list has the service's (providers.mjs).
    await this.services.list();
    return { ...result, model: this.services.served(`${service.ref}/${result.model}`)?.id ?? result.model };
  }
  // The session on the provider its next turn is for, as codex-acp asks it of the app-server it started again. Done again after it
  // failed partway, it goes on from the thread the session is on by then.
  async move(connection, params) {
    const sessionId = params.threadId, service = this.services.wanted;
    const { thread, provider, ...at } = this.at(sessionId) ?? { thread: sessionId, provider: this.providers.get(sessionId) };
    if (!provider || provider === params.modelProvider) {
      const result = await this.ask(connection, 'thread/resume', { ...params, threadId: thread });
      if (provider === GATEWAY && at.service !== service) this.keep(sessionId, { thread, provider, service });
      return result;
    }
    // Its goal goes with it, and waits for the turn that moves it.
    const result = await this.ask(connection, 'thread/fork', { ...params, threadId: thread, threadSource: 'user', deferGoalContinuation: true });
    const archive = threadId => connection.sendRequest('thread/archive', { threadId }).catch(error => log(`没能归档会话 ${sessionId} 留下的线程 ${threadId}：${error.message}`));
    const threadId = result.thread.id, mode = this.modes.get(sessionId);
    try {
      if (mode) await connection.sendRequest('thread/settings/update', { threadId, collaborationMode: { ...mode, settings: { ...mode.settings, model: result.model } } });
      this.keep(sessionId, { thread: threadId, provider: result.modelProvider, service });
    } catch (error) {
      await archive(threadId);
      throw new Error(`没能把会话换到新线程：${error.message}`, { cause: error });
    }
    this.usage.moved(sessionId);
    // With nowhere to keep where it went, the session opens again on the thread it left.
    if (this.state) await archive(thread);
    return result;
  }
}

export const threads = new CodexThreads({ state: process.env.CODA_PLUGIN_STATE, services, usage });
const before = '  constructor(connection) {\n    this.connection = connection;\n    this.connection.onUnhandledNotification((data) => {';
// Fails loudly once the locked adapter changes.
export function movedCodexThreads(source) {
  if (source.split(before).length !== 2) throw new Error('codex-acp thread patch no longer matches the locked adapter');
  return `import { threads as codaThreads } from ${JSON.stringify(import.meta.url)};\n${source.replace(/^#![^\n]*\n/, '').replace(before, before.replace('= connection', '= codaThreads.connect(connection)'))}`;
}

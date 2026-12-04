// Native OpenCode 2 plugin, loaded only through this ACP process's inline config. Public plugin API, checked with 2.1.4 and 2.4.3
// (`permission.hook('evaluate')` gets `{ sessionID, agent?, action, resources, effect, message? }` and sets `effect`; `tool.hook('execute.before')`
// rejects a call when it throws; `session.hook('context')` gets and may edit the model's tool list). ACP omits shell events. Subscribe
// before exposing the tool hook; acknowledge registration before the shell tool can return to ACP, so a fast prompt response cannot
// make Coda retire an apparently idle process. With the packaged flag (agent/packaged.mjs) the same plugin is the tool line: only
// the MCP servers the entry names run, everything else is unannounced, denied and unexecuted.
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { MANUAL, manualAllows } from '../agent/modes.mjs';

const DENY = '封装会话只运行 Coda 提供的 MCP 工具';
// OpenCode names an MCP tool `<server>_<tool>` (each part's non `[A-Za-z0-9_-]` replaced by `_`), and that effective name
// is also the permission action. Allowed servers in hand, the line is exact: a tool of one of them, and nothing else.
const namespace = name => String(name).replace(/[^A-Za-z0-9_-]/g, '_');

const events = new Set(['shell.created', 'shell.exited', 'session.created', 'session.inbox.enqueued',
  'session.inbox.delivered', 'session.inbox.cancelled', 'session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted']);

export default {
  id: 'coda.background-shells',
  async setup(ctx) {
    if (typeof ctx.options.socket !== 'string') throw new Error('Coda shell event socket is missing');
    // The packaged policy: the plugin holds the tool line (packaged.mjs hands the allowed server names over this
    // socket). Nothing but those servers' tools is announced to the model, allowed by permission, or run.
    const packaged = ctx.options.packaged === true;
    let allowed = new Set();
    const packagedAllows = name => [...allowed].some(server => typeof name === 'string' && name.startsWith(`${server}_`));
    const socket = createConnection(ctx.options.socket), pending = new Map(), abort = new AbortController();
    let sequence = 0;
    const created = new Set(), awaitingCreation = new Map(), sessions = new Set();
    const send = message => socket.write(`${JSON.stringify(message)}\n`);
    socket.on('error', () => {});
    socket.on('close', () => {
      abort.abort();
      for (const resolve of pending.values()) resolve(false);
      for (const resolve of awaitingCreation.values()) resolve();
      pending.clear(); awaitingCreation.clear();
    });
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    const lines = createInterface({ input: socket });
    lines.on('line', line => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m?.type === 'interrupt-handling' && sessions.has(m.sessionId)) {
        void ctx.session.interrupt({ sessionID: m.sessionId }).catch(() => {
          console.error('[coda.background-shells] 无法停止 OpenCode 的结果处理');
        });
        return;
      }
      // The entry's word on which MCP servers a packaged session runs; the namespaces are its own normalization.
      if (packaged && m?.type === 'packaged' && Array.isArray(m.servers))
        allowed = new Set(m.servers.filter(name => typeof name === 'string' && name).map(namespace));
      const resolve = pending.get(m?.id);
      if (resolve) { pending.delete(m.id); resolve(m.accepted === true); }
    });
    // Invoking next() starts the native subscription now, before setup completes and any session can execute a shell.
    const iterator = ctx.event.subscribe({ signal: abort.signal })[Symbol.asyncIterator]();
    const first = iterator.next();
    const pump = (async () => {
      for (let next = await first; !next.done; next = await iterator.next()) {
        const event = next.value;
        if (!events.has(event.type)) continue;
        // A shell belongs to its original Location. Its session may move before the completion notification, so
        // session lifecycle events remain visible from every observer; the adapter matches them to their shell owner.
        if (event.type.startsWith('shell.') && event.location && (event.location.directory !== ctx.location.directory
          || event.location.workspaceID !== ctx.location.workspaceID)) continue;
        // Only lifecycle/identity crosses the socket. Synthetic text and prompts may contain private material and are
        // unnecessary: the notifier's structured source/shellID is sufficient to associate delivery with the wait.
        let data = event.data;
        if (event.type === 'session.inbox.enqueued') {
          const meta = data.item.type === 'synthetic' ? data.item.payload?.metadata : null;
          if (meta?.source !== 'shell') continue;
          data = { sessionID: data.sessionID, inboxID: data.inboxID,
            item: { type: 'synthetic', payload: { metadata: { source: 'shell', shellID: meta.shellID } } } };
        } else if (event.type === 'session.created') {
          data = { sessionID: data.sessionID, parentID: data.parentID, title: data.title };
        }
        send({ type: 'event', event: { type: event.type, data } });
        if (event.type === 'shell.created') {
          created.add(data.info.id);
          if (created.size > 512) created.delete(created.values().next().value);
          awaitingCreation.get(data.info.id)?.();
        }
      }
    })().catch(() => { socket.destroy(); });
    const hook = await ctx.tool.hook('execute.after', async event => {
      const meta = event.status === 'completed' ? event.result?.metadata : null;
      if (!['shell', 'bash'].includes(event.tool) || meta?.status !== 'running' || typeof meta.shellID !== 'string') return;
      sessions.add(event.sessionID);
      if (socket.destroyed) return;
      // The after hook can run before the event subscriber consumes shell.created. Keep the wire in native order.
      if (!created.has(meta.shellID)) await new Promise(resolve => {
        const timer = setTimeout(() => { awaitingCreation.delete(meta.shellID); socket.destroy(); resolve(); }, 5000);
        awaitingCreation.set(meta.shellID, () => { clearTimeout(timer); awaitingCreation.delete(meta.shellID); resolve(); });
      });
      if (socket.destroyed) return;
      const id = sequence++;
      let timer;
      const accepted = await new Promise(resolve => {
        pending.set(id, accepted => { clearTimeout(timer); resolve(accepted); });
        // Never wedge the tool if the adapter is gone. Coda marks already registered waits as unconfirmed on disconnect.
        timer = setTimeout(() => { pending.delete(id); socket.destroy(); resolve(false); }, 5000);
        send({ type: 'background', id, shellId: meta.shellID, sessionId: event.sessionID, toolCallId: event.id });
      });
      if (!accepted) console.error('[coda.background-shells] 无法登记后台命令，Coda 不能跟踪其结果');
    });
    // A packaged session announces the allowed servers' tools as the model's own list: OpenCode wraps an MCP server's
    // tools inside its Code Mode `execute` by default (the registry's `codemode` option, checked with 2.1.4 and 2.4.3),
    // so each allowed one is turned into a direct tool — the transform re-runs on every registry read, catching a
    // server that connects after the plugin loaded. Everything else is taken out of the model's list, whatever the
    // session's agent or its rules would have shown.
    const direct = packaged ? await ctx.tool.transform(editor => {
      for (const tool of editor.list()) if (packagedAllows(tool.id) && tool.options?.codemode !== false)
        editor.update(tool.id, each => { each.options.codemode = false; });
    }) : null;
    const instructions = await ctx.session.hook('context', event => {
      if (packaged) {
        for (const name of Object.keys(event.tools ?? {})) if (!packagedAllows(name)) delete event.tools[name];
        return;
      }
      if (event.tools.shell) event.tools.shell.description += ' For a finite background job, use background=true and keep the actual command in the foreground inside that shell. Do not add nohup, disown, or &; the completion notification tracks the shell, not detached descendants.';
    });
    // `coda-manual` asks about all but reading, yet a project's saved approval (made in any agent) turns an ask into an allow
    // after the agent's rules. Ask again for what the mode itself does not allow; a deny is never touched. A packaged
    // session holds a line of its own instead: an allowed server's tool is allowed, everything else is denied — the
    // agent's rules, a saved approval, an old session's state, none of them loosens it, and nothing ever asks.
    const permissions = await ctx.permission.hook('evaluate', async event => {
      if (packaged) {
        if (packagedAllows(event.action)) { event.effect = 'allow'; return; }
        event.effect = 'deny';
        event.message = DENY;
        return;
      }
      if (event.effect !== 'allow' || manualAllows(event.action, event.resources)) return;
      let agent = event.agent;
      try { agent ??= (await ctx.session.get({ sessionID: event.sessionID }))?.agent; } catch { return; }
      if (agent === MANUAL) event.effect = 'ask';
    });
    // The same line before execution, in the other plugin API's word: a call the model got through anyway — a name never
    // announced, or announced by an agent whose rules allowed it — is rejected before the tool runs, before its own
    // permission is even asked. Only a packaged session installs this; nothing of it becomes an approval.
    const gate = packaged
      ? await ctx.tool.hook('execute.before', async event => { if (!packagedAllows(event.tool)) throw new Error(DENY); })
      : null;
    return async () => { await hook.dispose(); await instructions.dispose(); await permissions.dispose(); if (direct) await direct.dispose(); if (gate) await gate.dispose(); abort.abort(); socket.destroy(); lines.close(); await pump; };
  },
};

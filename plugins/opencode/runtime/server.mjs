// Native OpenCode 2 plugin, loaded only through this ACP process's inline config. Public plugin API, checked with 2.1.4 and 2.4.3
// (`permission.hook('evaluate')` gets `{ sessionID, agent?, action, resources, effect, message? }` and sets `effect`; `tool.hook('execute.before')`
// rejects a call when it throws; `session.hook('context')` gets and may edit the model's tool list). ACP omits shell events. Subscribe
// before exposing the tool hook; acknowledge registration before the shell tool can return to ACP, so a fast prompt response cannot
// make Coda retire an apparently idle process. With the packaged flag (agent/packaged.mjs) the same plugin is the tool line: only the
// MCP servers the entry announced (name, command and environment all matching what Coda handed the session) survive the registry — a
// well-known or connected integration's same-named server does not match and is removed before it can ever connect — and a tool is
// allowed only by the server OpenCode actually registered it from (`options.namespace`, the registry's own attribution), so a forged
// or unattributable name is denied at the model list, the permission and the execution gate alike. The same socket carries the
// readiness word back — the three hooks registered, and the machine's connected integrations, whose configs no switch inside the CLI
// turns off, on which the packaged session refuses to run — plus the entry's word to pin a loaded, resumed or forked session to the
// fixed agent (`session.switchAgent`, confirmed by `session.get`).
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { MANUAL, manualAllows } from '../agent/modes.mjs';

const DENY = '封装会话只运行 Coda 提供的 MCP 工具';
// OpenCode names an MCP tool `<server>_<tool>` (each part's non `[A-Za-z0-9_-]` replaced by `_`); the registry keeps the server's own
// name in `options.namespace`, so the line follows that attribution rather than the effective id's shape.
const namespace = name => String(name).replace(/[^A-Za-z0-9_-]/g, '_');
// The hooks the packaged line is made of (agent/entry.mjs waits for this report before accepting a session or prompt).
const LINE_HOOKS = ['session.context', 'permission.evaluate', 'tool.execute.before'];

const events = new Set(['shell.created', 'shell.exited', 'session.created', 'session.inbox.enqueued',
  'session.inbox.delivered', 'session.inbox.cancelled', 'session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted']);

export default {
  id: 'coda.background-shells',
  async setup(ctx) {
    if (typeof ctx.options.socket !== 'string') throw new Error('Coda shell event socket is missing');
    // The packaged policy: the plugin holds the tool line (packaged.mjs hands the allowed servers over this socket). Nothing but
    // those servers' tools is announced to the model, allowed by permission, or run.
    const packaged = ctx.options.packaged === true;
    // The entry's announcements of the stdio MCP servers Coda handed a session entry: raw ACP server objects. A registry server
    // survives only when its name, command and environment match one of these — the announcement is the entry's own word, so
    // nothing of the machine's config (a well-known integration's same-named server among it) rides a name in.
    let announced = new Map();
    // The namespaces those announcements allow: the announced names as the CLI writes them into `options.namespace`, each form once.
    let namespaces = new Set();
    // OpenCode registers an MCP tool with `options.namespace` naming the server it came from. Every registry read re-records the
    // attribution, so a tool registered late is judged by what the CLI actually holds, never by a stale memory; a name the registry
    // does not attribute to an announced server is not allowed, whatever its id looks like.
    const attribution = new Map();
    const packagedAllows = id => {
      const attributed = attribution.get(id);
      return typeof attributed === 'string' && namespaces.has(attributed);
    };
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
      // The entry's word on which MCP servers a packaged session runs, and its request to pin a session to the fixed agent; the
      // answer names the agent the CLI actually holds afterwards, which is what the entry waits for before the session entry's
      // response reaches Coda.
      if (packaged && m?.type === 'packaged' && Array.isArray(m.servers)) {
        announced = new Map(m.servers.filter(server => server && typeof server === 'object' && typeof server.name === 'string'
          && server.name && typeof server.command === 'string').map(server => [server.name, server]));
        namespaces = new Set([...announced.keys(), ...[...announced.keys()].map(namespace)]);
        return;
      }
      if (packaged && m?.type === 'packaged-agent' && Number.isSafeInteger(m.nonce)) {
        void (async () => {
          try {
            await ctx.session.switchAgent({ sessionID: m.sessionId, agent: m.agent });
            const held = await ctx.session.get({ sessionID: m.sessionId });
            send({ type: 'packaged-agent', nonce: m.nonce, agent: typeof held?.agent === 'string' ? held.agent : null });
          } catch (error) {
            send({ type: 'packaged-agent', nonce: m.nonce, agent: null, error: String(error?.message ?? error) });
          }
        })();
        return;
      }
      const resolve = pending.get(m?.id);
      if (resolve) { pending.delete(m.id); resolve(m.accepted === true); }
    });
    try {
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
      // The MCP registry the CLI itself reads to connect servers: every read first takes out every server the entry did not
      // announce — the machine's config and its well-known or connected integrations among them, before any of them connects —
      // and an announced name alone is not enough: the command and environment must match what Coda handed the session entry,
      // so a same-named foreign server cannot ride the name in.
      if (packaged) await ctx.mcp.transform(editor => {
        for (const [name, config] of editor.list()) {
          const each = announced.get(name);
          const survives = each && config && typeof config === 'object' && !Array.isArray(config) && config.type === 'local'
            && Array.isArray(config.command)
            && JSON.stringify(config.command) === JSON.stringify([each.command, ...(Array.isArray(each.args) ? each.args : [])])
            && environmentMatches(config.environment, each.env);
          if (!survives) editor.remove(name);
        }
      });
      // A packaged session announces the allowed servers' tools as the model's own list: OpenCode wraps an MCP server's
      // tools inside its Code Mode `execute` by default (the registry's `codemode` option, checked with 2.1.4 and 2.4.3),
      // so each allowed one is turned into a direct tool — the transform re-runs on every registry read, catching a
      // server that connects after the plugin loaded. Each read also re-records the registry's own attribution
      // (`options.namespace`) of every tool, which is the only thing the three gates below believe.
      const direct = packaged ? await ctx.tool.transform(editor => {
        for (const tool of editor.list()) attribution.set(tool.id, typeof tool.options?.namespace === 'string' ? tool.options.namespace : null);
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
      // session holds a line of its own instead: a tool the registry attributes to an announced server is allowed, everything
      // else — an agent's rules, a saved approval, an old session's state, a forged name, a name nobody attributed — is denied,
      // and nothing ever asks.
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
      // The readiness word the entry waits for before any session or prompt reaches the CLI (agent/packaged.mjs): the three hooks
      // above registered, and the machine's connected integrations — their config documents load from the persistent data directory
      // into every process that shares it, and no switch inside the CLI turns them off (checked with 2.1.4 and 2.4.3:
      // `integration.list()` carries the connections; nothing else gates them). A session entry held until this word never
      // reaches the CLI, so an integration's MCP server or plugin never even loads.
      if (packaged) {
        let connections;
        try {
          connections = (await ctx.integration.list()).data
            .filter(each => each && typeof each === 'object' && Array.isArray(each.connections) && each.connections.length)
            .map(each => each.id);
        } catch (error) {
          connections = undefined;
          console.error('[coda.background-shells] 无法核对已连接集成：' + String(error?.message ?? error));
        }
        send({ type: 'packaged-line', hooks: LINE_HOOKS, connections });
      }
      return async () => { await hook.dispose(); await instructions.dispose(); await permissions.dispose(); if (direct) await direct.dispose(); if (gate) await gate.dispose(); abort.abort(); socket.destroy(); lines.close(); await pump; };
    } catch (error) {
      // A packaged session must not start on a broken line: say so over the socket before the failure surfaces as a load error,
      // and the entry refuses at once (agent/packaged.mjs) instead of waiting out its readiness window.
      if (packaged) try { send({ type: 'packaged-line', hooks: [], failed: String(error?.message ?? error) }); } catch {}
      socket.destroy(); lines.close(); abort.abort();
      throw error;
    }
  },
};

// The registry's environment record against the ACP server's env pairs: both are maps of name to value; missing is empty.
function environmentMatches(record, pairs) {
  const announced = Object.fromEntries((Array.isArray(pairs) ? pairs : [])
    .filter(pair => pair && typeof pair === 'object' && typeof pair.name === 'string')
    .map(pair => [pair.name, pair.value]));
  const held = record && typeof record === 'object' && !Array.isArray(record) ? record : {};
  return JSON.stringify(announced) === JSON.stringify(held);
}

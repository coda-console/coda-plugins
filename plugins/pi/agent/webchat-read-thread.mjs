import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { WEB_CHAT, WEB_IDS, WEB_LEVELS, modelValue, webChoiceDigest } from './config-options.mjs';

const name = 'mcp__coda__read_thread';
const half = 10 * 1024; // Half of pi-mcp's UTF-8 budget
const maxBytes = 16 * 1024 * 1024; // Local bridge request limit
export const unsent = '读取会话工具已执行，无法核实权限、完整结果或大小，结果未发送，请勿重复执行。';

function check(ok) {
  if (!ok) throw Error(unsent);
}

// Mirror pi-mcp 1.5.2 limitMcpContent. Pi's embedded extension SDK does not
// export pi-mcp. The path is opaque metadata, never a source of content.
function verifiedText({ structuredContent: raw, content, details, isError }) {
  check(isError === false && details?.server === 'coda' && details.tool === 'read_thread' &&
    (raw?.isError === undefined || raw.isError === false) && Array.isArray(raw?.content) && raw.content.length &&
    raw.content.every(b => b?.type === 'text' && typeof b.text === 'string' && b.text.isWellFormed()));
  const text = raw.content.map(b => b.text).join('\n');
  check(text.trim() && Buffer.byteLength(text) <= maxBytes);
  const bytes = Buffer.from(text);
  if (bytes.length <= half * 2) {
    check(!details.fullOutputPath && same(content, raw.content.map(b => ({ type: 'text', text: b.text }))));
    return text;
  }
  const path = details.fullOutputPath;
  check(typeof path === 'string' && path.length);
  let left = half, right = bytes.length - half;
  while ((bytes[left] & 0xc0) === 0x80) left--;
  while ((bytes[right] & 0xc0) === 0x80) right++;
  let removed = 0;
  for (let i = left; i < right; i++) if ((bytes[i] & 0xc0) !== 0x80) removed++;
  let lines = text.endsWith('\n') ? 0 : 1;
  for (const byte of bytes) if (byte === 10) lines++;
  const excerpt = `Warning: truncated output (original token count: ${Math.ceil(bytes.length / 4)})\nTotal output lines: ${lines}\n\n` +
    `${bytes.toString('utf8', 0, left)}…${removed} chars truncated…${bytes.toString('utf8', right)}` +
    `\n\n[Full output: ${path} (read it with offset/limit)]`;
  check(same(content, [{ type: 'text', text: excerpt }]));
  return text;
}

function prefix(body, length) {
  return createHash('sha256').update(JSON.stringify([body.tools, body.tool_choice, body.messages.slice(0, length)])).digest('hex');
}

export function webReadThread(pi, service) {
  const { PI_CODA_WEB_SESSION: session, PI_CODA_WEB_MCP: tag, CODA_PLUGIN_STATE: state, CODA_PLUGIN_PATH: root } = process.env;
  const reads = new Map();
  let scope, previous, total = 0;
  function clear() {
    reads.clear();
    total = 0;
    scope = previous = undefined;
  }

  function authorization(model, id, level) {
    if (!tag || !root || !state || !id || id !== session || model.provider !== WEB_CHAT ||
        !WEB_IDS.includes(model.id) || model.api !== service.api || model.baseUrl !== service.url ||
        (model.id !== 'gemini-web' && !WEB_LEVELS.includes(level))) return;
    const servers = pi.getMcpServers().filter(s => s.name === 'coda');
    const tools = pi.getAllTools().filter(t => t.name === name);
    const [server] = servers, [tool] = tools;
    if (servers.length !== 1 || server.extensionPath !== join(root, 'agent', 'coda-mcp.mjs') ||
        server.config.description !== tag || server.config.exposure !== 'direct' ||
        tools.length !== 1 || tool.sourceInfo?.path !== 'builtin:mcp' || tool.sourceInfo.source !== 'builtin' || tool.exposure !== 'direct' ||
        tool.namespace?.name !== 'mcp__coda' || tool.namespace.description !== tag || !pi.getActiveTools().includes(name)) return;
    // Only consult the existing owner receipt. Re-selecting even the same
    // model creates a new authorization lifetime.
    const receipt = join(state, 'webchat', id);
    const digest = webChoiceDigest(id, service.url, modelValue(model), level, model.webBinding);
    try {
      if (readFileSync(receipt, 'utf8') === digest) return digest + statSync(receipt, { bigint: true }).ctimeNs;
    } catch { /* missing or revoked owner choice */ }
  }

  for (const event of ['session_start', 'session_shutdown', 'model_select', 'thinking_level_select', 'session_compact'])
    pi.on?.(event, clear);

  pi.on?.('agent_end', () => {
    if ([...reads.values()].some(read => !read.sent)) clear();
  });

  // Only a call issued by this stream can enter the pipeline. Snapshot the
  // result before later hooks and check it again after all hooks have run.
  for (const [step, type] of ['tool_call', 'tool_result', 'tool_execution_end'].entries()) {
    pi.on?.(type, (event, ctx) => {
      const read = reads.get(event.toolCallId);
      if (!read) return;
      try {
        check(read.step === step && event.toolName === name && event.parentToolCallId === undefined &&
          scope === authorization(ctx.model, ctx.sessionManager.getSessionId(), ctx.thinkingLevel));
        if (step < 2) check(same(event.input, read.args));
        if (step === 1) {
          read.text = verifiedText(event);
          total += Buffer.byteLength(read.text);
          check(total <= maxBytes);
          read.raw = structuredClone(event.structuredContent);
          read.content = structuredClone(event.content);
          read.details = structuredClone(event.details);
        }
        if (step === 2) {
          check(event.isError === false && !event.result.isError && same(event.result.structuredContent, read.raw) &&
            same(event.result.details, read.details) && same(event.result.content, read.content));
          delete read.raw;
        }
        read.step++;
      } catch { clear(); }
    });
  }

  return function prepare(model, context, id, level) {
    const current = authorization(model, id, level);
    if (!current || current !== scope) clear();
    scope = current;
    const pending = new Set();
    const remaining = new Set(reads.keys());
    try {
      for (const m of context.messages) {
        if (m.role === 'assistant') {
          for (const call of m.content) {
            if (call.type !== 'toolCall' || call.name !== name) continue;
            check(m.provider === model.provider && m.api === model.api && m.model === model.id &&
              remaining.delete(call.id) && same(reads.get(call.id).args, call.arguments));
            pending.add(call.id);
          }
        }
        if (m.role !== 'toolResult' || m.toolName !== name) continue;
        const read = reads.get(m.toolCallId);
        check(pending.delete(m.toolCallId) && read?.step === 3 && m.isError === false &&
          same(m.content, read.content) && same(m.details, read.details));
      }
      check(!pending.size && !remaining.size);
    } catch {
      clear();
      throw Error(unsent);
    }
    if (!current) return;
    let sent;
    return {
      // Only touch the serialized POST, after Pi's provider hooks. Preserve the
      // expanded prefix on follow-ups without changing Pi's transcript.
      body(body) {
        check(scope === current && current === authorization(model, id, level) && body.model === model.id &&
          (model.id === 'gemini-web' || body.reasoning_effort === level));
        const { messages } = body;
        // Compare and remember Pi's original prefix before expanding it.
        const hash = prefix(body, messages.length);
        if (reads.size) {
          check(previous && messages.length > previous.length && prefix(body, previous.length) === previous.hash);
          const [reply, ...delta] = messages.slice(previous.length);
          check(reply.role === 'assistant' && (reply.content ?? '') === previous.text && same(reply.tool_calls, previous.calls));
          if (previous.calls) {
            const ids = new Set(previous.calls.map(call => call.id));
            check(delta.length === ids.size && delta.every(m => m.role === 'tool' && ids.delete(m.tool_call_id)));
          } else check(delta.length && delta.every(m => m.role === 'user'));

          const outputs = new Set(reads.keys());
          for (const m of messages) {
            if (m.role !== 'tool' || !reads.has(m.tool_call_id)) continue;
            const read = reads.get(m.tool_call_id);
            check(outputs.delete(m.tool_call_id) && m.content === read.content.map(b => b.text).join('\n'));
            m.content = read.text;
          }
          check(!outputs.size);
        }
        const choice = body.tool_choice;
        sent = { length: messages.length, hash,
          declared: (!choice || choice === 'auto' || choice === 'required' || choice.function?.name === name) &&
            body.tools?.filter(t => t.function.name === name).length === 1 };
        const json = JSON.stringify(body);
        if (reads.size) check(Buffer.byteLength(json) <= maxBytes);
        return json;
      },
      done(message) {
        if (!sent || scope !== current) return;
        for (const read of reads.values()) read.sent = true;
        const calls = message.content.filter(c => c.type === 'toolCall');
        if (new Set(calls.map(c => c.id)).size !== calls.length) return clear();
        previous = {
          ...sent,
          text: message.content.filter(b => b.type === 'text').map(b => b.text).join(''),
          calls: calls.length ? calls.map(c => ({ id: c.id, type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) : undefined,
        };
        for (const call of calls) {
          if (call.name !== name) continue;
          if (!sent.declared || !call.id || reads.has(call.id) || message.stopReason !== 'toolUse') return clear();
          reads.set(call.id, { args: structuredClone(call.arguments), step: 0 });
        }
      },
      clear,
    };
  };
}

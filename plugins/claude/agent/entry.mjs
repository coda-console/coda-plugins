#!/usr/bin/env node
// The Claude agent as Coda starts it (the plugin's `contributes.agents`): Claude Code through the plugin's own Claude Agent SDK
// (its `@anthropic-ai/claude-agent-sdk` dependency), speaking ACP and Coda's waits over standard input and output
// (session.mjs). It ends when Coda's side of the pipe closes, when it is told to, or when its session ends.
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { ClaudeSession } from './session.mjs';
import { prepareEntry } from './private.mjs';
import { agentPolicy } from './policy.mjs';

// Before anything the entry does, whichever way it was started: forgetting isolated sessions is a borrowed run's too.
try { agentPolicy(process.env, !!process.env.CODA_CLAUDE_FRIEND_MCP || process.argv[2] === '--forget-isolated'); }
catch (error) { process.stderr.write(`${error.message}\n`); process.exit(1); }

if (process.argv.includes('--help')) {
  process.stdout.write('coda-claude: Claude Code as an ACP agent for Coda over standard input and output; no terminal UI.\n');
} else if (process.argv[2] === '--forget-isolated') {
  const { listSessions, deleteSession } = await import('@anthropic-ai/claude-agent-sdk');
  const dir = process.cwd();
  for (const { sessionId } of await listSessions({ dir, includeWorktrees: false })) {
    await deleteSession(sessionId, { dir });
  }
} else {
  const borrowedDirectory = process.env.CODA_CLAUDE_FRIEND_MCP ? process.cwd() : undefined;
  const layout = borrowedDirectory || process.env.CODA_AGENT_POLICY ? await prepareEntry(borrowedDirectory) : undefined;
  if (layout) process.chdir(layout.cwd);
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  for (const name of ['query', 'getSessionInfo', 'renameSession']) {
    if (typeof sdk[name] !== 'function') throw new Error(`Claude SDK 缺少所需接口：${name}`);
  }
  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    // A Claude process must not outlive this one even if closing the SDK hangs; the session host has a shorter grace of its own.
    setTimeout(() => process.exit(code || 1), 5000).unref();
    try { await session.close(); } finally { process.stdout.write('', () => process.exit(code)); }
  };
  const borrowedUrl = process.env.CODA_CLAUDE_FRIEND_MCP;
  // What the launcher's loopback meets of the controller for each server (friend-runtime.mjs), kept as it is told, while the
  // session watches: settled once what it had met by then is told, or once it cannot be.
  const trouble = new Map();
  const borrowed = borrowedUrl ? { directory: borrowedDirectory, probeRoot: true, server: { type: 'http', url: borrowedUrl }, trouble,
    watchTrouble(signal) {
      const synced = Promise.withResolvers();
      (async () => {
        const { body } = await fetch(borrowedUrl + '?trouble', { signal });
        for await (const line of createInterface({ input: Readable.fromWeb(body) })) {
          const { snapshot, name, state } = JSON.parse(line);
          if (snapshot) {
            trouble.clear();
            for (const [name, state] of Object.entries(snapshot)) trouble.set(name, state);
            synced.resolve();
          } else if (state) trouble.set(name, state); else trouble.delete(name);
        }
      })().catch(() => {}).finally(synced.resolve);
      return synced.promise;
    } } : undefined;
  const session = new ClaudeSession({ sdk, layout, borrowed, onEnded: () => void stop(1) });
  session.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))).closed.then(() => stop());
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => void stop());
}

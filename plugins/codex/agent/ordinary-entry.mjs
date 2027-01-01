// An ordinary Codex session (entry.mjs, no agent policy): the locked codex-acp, run in this process with Coda's
// patches, which fail the start once the adapter changes. Between it and Coda the entry speaks Coda's protocol for it
// (waits.mjs, docs/agent-protocol.md), and of its own check of a call as that call's (reviews.mjs): its session instructions become the thread's developer instructions (instructions.mjs),
// and a steer that finds no turn going is answered `promptRequired` (steering.mjs); Codex's async messages are shown and its
// async questions asked as cards whose answers it is given within the same turn (questions.mjs); its context compactions told as
// `compaction_update` (compaction.mjs); what of Codex is not adapted
// is told to Coda (unrecognized.mjs); the models of the model service chosen in Coda join Codex's own (providers.mjs), a session that moves to one going on in another thread of Codex's under the same ID (threads.mjs), and a prompt is answered with the usage of its whole turn, subagents' too (usage.mjs). the session's own temporary directory is writable in its sandbox (session-tmp.mjs). What Coda wants of Codex beyond ACP is set here: the mode a session starts in, and
// which Codex program runs, through the account bridge when「多账号」chooses the account (accounts.mjs).
import { createRequire, registerHooks } from 'node:module';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRemoteMode, usesAccountBridge } from '../lib/config.mjs';
import { readLines } from './lines.mjs';
import { orderedCodexTitles } from './titles.mjs';
import { continuedCodexSubagents } from './subagents.mjs';
import { describeExit, followCodexProcessExit, listenExit } from './process-exit.mjs';
import { networkedCodexDevelopment } from './network.mjs';
import { manualCodexApproval } from './manual-mode.mjs';
import { codexOptionsAsShown } from './options.mjs';
import { instructedCodexThreads } from './instructions.mjs';
import { promptRequiredCodexSteering } from './steering.mjs';
import { servedCodexModels } from './providers.mjs';
import { movedCodexThreads } from './threads.mjs';
import { countedCodexUsage, toldAsItGoes, usage } from './usage.mjs';
import { input, listen, relayedCodexStreams } from './relay.mjs';
import { CodexWaits } from './waits.mjs';
import { CodexReviews } from './reviews.mjs';
import { explainCodexError, reportedCodexFailures } from './errors.mjs';
import { reportedCodexSleeps } from './sleep.mjs';
import { reportedCodexCompactions } from './compaction.mjs';
import { codexDisplayNames } from './display.mjs';
import { trustedCodaMcpRequests } from './mcp-policy.mjs';
import { writableCodexSessionTmp } from './session-tmp.mjs';
import { disableCodexMemory, withoutNativeMemory } from './memory.mjs';
import { refreshOnCodexQuota } from './quota.mjs';
import { CodexQuestions, shownCodexAsyncMessages } from './questions.mjs';
import { CodexUnrecognized, listenUnrecognized, reportedCodexUnrecognized } from './unrecognized.mjs';

const env = process.env;
env.CODEX_CONFIG = JSON.stringify(withoutNativeMemory(JSON.parse(env.CODEX_CONFIG || '{}')));
// Coda owns the permission boundary. An explicit launch mode or later ACP selection still wins.
env.INITIAL_AGENT_MODE ??= 'agent-full-access';
// A consumer of the space's hosting runs no Codex of its own: one given by `CODEX_PATH` would go round the centre's account.
if (isRemoteMode(env) && env.CODEX_PATH) {
  process.stderr.write('远端集中托管模式不支持自定义 CODEX_PATH，请移除该环境变量后重试\n');
  process.exit(1);
}
// The Codex this session runs, as the handshake's `agentInfo` names it (Coda's protocol「Agent 版本」): the connection's own
// program when it sets one, else the plugin's locked @openai/codex.
const own = env.CODEX_PATH;
function codexVersion() {
  if (own) return /\d+\.\d+\.\d+[\w.+-]*/.exec(spawnSync(own, ['--version'], { encoding: 'utf8', timeout: 3000 }).stdout ?? '')?.[0] ?? null;
  try { return JSON.parse(readFileSync(createRequire(import.meta.url).resolve('@openai/codex/package.json'), 'utf8')).version; } catch { return null; }
}
// With「多账号」on (the setting `codex.multipleAccounts`) or the accounts hosted by the space (`codex.accountHosting`, host or remote) the managed account chosen is the one (accounts.mjs): codex-acp then
// runs the account bridge as its Codex, through a small program written into this plugin's state, named for what it runs. A Codex
// program of the connection's own (`CODEX_PATH`) keeps its own login.
if (!env.CODEX_PATH && usesAccountBridge(env) && env.CODA_PLUGIN_STATE) {
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const program = `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL('./accounts.mjs', import.meta.url)))} "$@"\n`;
  const shim = join(env.CODA_PLUGIN_STATE, `account-bridge-${createHash('sha256').update(program).digest('hex').slice(0, 12)}`);
  if (!existsSync(shim)) { writeFileSync(`${shim}.${process.pid}`, program, { mode: 0o700 }); renameSync(`${shim}.${process.pid}`, shim); }
  env.CODEX_PATH = shim;
}

const version = codexVersion();
const waits = new CodexWaits({ agentInfo: version ? { name: 'codex', version } : null, say: message => say(message) }), parse = line => { try { return JSON.parse(line); } catch { return null; } };
const reviews = new CodexReviews(), questions = new CodexQuestions(), unrecognized = new CodexUnrecognized();
const write = message => process.stdout.write(`${JSON.stringify(message)}\n`), live = toldAsItGoes(write);
const say = message => { for (const each of waits.toCoda(message)) { write(each); live.written(each); } };
const toCodex = message => {
  const { agent, coda } = waits.fromCoda(message);
  for (const each of agent) input.write(`${JSON.stringify(each)}\n`);
  for (const each of coda) say(each);
};
const pass = said => {
  const { agent, coda } = questions.announce(said);
  for (const each of agent) toCodex(each);
  for (const each of coda) say(codexDisplayNames(explainCodexError(each)));
};
listen(line => {
  for (const message of waits.fromAgent(parse(line))) for (const told of unrecognized.fromAgent(message)) for (const each of reviews.fromAgent(told)) pass(questions.fromAgent(each));
});
// The Codex process ended on its own, not as Coda's input closing stops it: the log and the turns waiting on it say how
// (process-exit.mjs).
// What codex-acp did not fail itself of the commands in the background is failed before stdout is flushed.
listenExit(exit => {
  if (waits.stopping) return;
  const message = describeExit(exit);
  process.stderr.write(`${message}\n`);
  for (const each of waits.fail(message, usage.ended)) say(each);
}, () => { for (const each of waits.endTasks(waits.stopping ? 'cancelled' : 'failed')) say(each); });
listenUnrecognized(report => { for (const each of unrecognized.report({ ...report, sessionId: report.sessionId ?? waits.root })) say(each); });
readLines(process.stdin).on('line', line => {
  const message = parse(line);
  if (!message || typeof message !== 'object') return;
  live.fromCoda(message);
  waits.codaRequest(message);
  unrecognized.fromCoda(message);
  pass(questions.fromCoda(message));
}).on('close', () => { waits.stopping = true; for (const each of waits.endTasks('cancelled')) say(each); input.end(); });

// codex-acp as Node finds it from here (its package names dist/index.js as its main): the plugin's own dependency.
const adapter = new URL(import.meta.resolve('@agentclientprotocol/codex-acp'));
registerHooks({ load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (url !== adapter.href) return loaded;
  const source = reportedCodexUnrecognized(shownCodexAsyncMessages(reportedCodexCompactions(reportedCodexSleeps(reportedCodexFailures(codexOptionsAsShown(relayedCodexStreams(orderedCodexTitles(followCodexProcessExit(continuedCodexSubagents(
    promptRequiredCodexSteering(instructedCodexThreads(countedCodexUsage(movedCodexThreads(servedCodexModels(networkedCodexDevelopment(manualCodexApproval(writableCodexSessionTmp(trustedCodaMcpRequests(Buffer.from(loaded.source).toString('utf8'))))))))))))))))))));
  return { ...loaded, source: refreshOnCodexQuota(disableCodexMemory(source)) };
} });
await import(adapter.href);

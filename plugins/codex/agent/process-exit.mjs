// codex-acp 1.12.0 outlives its Codex app-server. When that child exits on its own, the adapter only
// fails background tasks: a started turn keeps waiting for a completion that never comes, and every
// later request fails against the dead child. Follow the child out instead, so the session host reports
// an agent exit. A deliberate provider restart moves the generation first, and stays unaffected. How the child exited (code or
// signal, and the end of its stderr) is told to the entry first, which logs it and answers the turns still waiting with it, so
// the backend settles them with that error. Fails loudly once the adapter changes, `getRecentStderr` included, which the patch calls
// from the exit callback.
const before = `.once("exit", () => {
      if (generation !== this.codexProcessGeneration) return;
      void this.finishAllAsyncTasks("failed", "after the Codex process exited");`;
// The tasks codex-acp did not fail are told to the entry (`settled`) before stdout is flushed and the process exits.
const after = `.once("exit", (code, signal) => {
      if (generation !== this.codexProcessGeneration) return;
      codaProcessExit.exited({ code, signal, stderr: this.getRecentStderr() });
      void this.finishAllAsyncTasks("failed", "after the Codex process exited").finally(() => {
        codaProcessExit.settled();
        logger.log("Codex process exited; ending the adapter with it");
        process.stdout.write("", () => process.exit(1));
      });`;
export function followCodexProcessExit(source) {
  if (source.split(before).length !== 2 || !source.includes('this.getRecentStderr = ')) throw new Error('codex-acp process exit patch no longer matches the locked adapter');
  return `import * as codaProcessExit from ${JSON.stringify(import.meta.url)};\n${source.replace(/^#![^\n]*\n/, '').replace(before, after)}`;
}

let heard = () => {}, finished = () => {};
export const listenExit = (listener, settle = () => {}) => { heard = listener; finished = settle; };
export const exited = exit => heard(exit);
export const settled = () => finished();
// What Coda's turn error and the log say of it: how the Codex process ended, and the last lines it wrote to stderr.
export function describeExit({ code, signal, stderr }) {
  const tail = stderr.trim().split('\n').slice(-5).join('\n').slice(-1000);
  return `Codex 进程意外退出（${signal ? `被信号 ${signal} 终止` : `退出码 ${code}`}）${tail ? `，stderr 末尾：\n${tail}` : ''}`;
}

// The error that ends a prompt as the process ends (docs/agent-protocol.md「原生会话已结束」): the category tells Coda the native
// session is over, not that the service failed. `input` is not written: nothing the
// process said proves this prompt was read, and Coda then resumes by checking first, with the whole original input. `usage`: what
// the session used that no answer told (usage.mjs), null for none.
export const endedError = (message, usage = null) => ({ code: -32603, message,
  data: { _meta: { coda: { failure: { kind: 'session_ended' }, ...(usage && { usage }) } } } });

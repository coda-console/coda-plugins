// Questions to a Grok of its own over ACP, as its own clients ask them: the results of `_x.ai/...` extension methods, in
// order (a step may be a list of methods tried in turn: the next is asked only when one answers "Method not found", as a CLI
// that is older or newer than another has the same question under another name). One process answers them all, as starting it takes seconds; each is asked once the one before is answered, as an
// answer may change what the next one reads (a subscription check renews the login and fills in its name). `stop(results)`, given
// the answers so far (those not asked yet undefined), ends the asking at once when it says so, the rest never asked.
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// The installer puts the binary here whatever GROK_HOME says; the login lives in GROK_HOME. The same the agent runs.
export const grokHome = (env = process.env) => env.GROK_HOME || join(homedir(), '.grok');
// The Grok CLI Coda found on this machine (the `grok` tool of `contributes.tools`) and hands over as CODA_TOOLS; null when it did
// not (no variable, not JSON, no such entry), which a record says as "not installed". Nothing here looks for one.
export function grokTool(env = process.env) {
  let path;
  try { path = JSON.parse(env.CODA_TOOLS).grok; } catch {}
  return typeof path === 'string' && path ? path : null;
}

const METHOD_NOT_FOUND = -32601;
export function grokAsk(steps, { binary = grokTool(), env = process.env, timeoutMs = 20000, stop } = {}) {
  if (!binary) return Promise.reject(new Error('这台机器上找不到 Grok CLI'));
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['agent', '--no-leader', 'stdio'], { cwd: tmpdir(), env, stdio: ['pipe', 'pipe', 'ignore'] });
    const candidates = steps.map(step => [step].flat());
    const answers = steps.map(() => undefined);
    let buffer = '', settled = false, step = 0, candidate = 0, nextId = 2, pending = null;
    const finish = (error, value) => {
      if (settled) return; settled = true; clearTimeout(timer); child.kill();
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('Grok 没有回答')), timeoutMs);
    const send = (id, method, params = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const ask = () => { pending = nextId++; send(pending, candidates[step][candidate]); };
    child.on('error', error => finish(error));
    child.on('close', () => finish(new Error('Grok 已退出')));
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (let i; (i = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) ask();
        else if (pending !== null && message.id === pending) {
          const method = candidates[step][candidate];
          if (message.error) {
            if (message.error.code === METHOD_NOT_FOUND && candidate + 1 < candidates[step].length) { candidate++; ask(); continue; }
            return finish(new Error(`${method}: ${message.error.message ?? 'Grok 返回错误'}`));
          }
          answers[step++] = message.result; candidate = 0;
          if (step === steps.length || stop?.(answers)) finish(null, answers);
          else ask();
        }
      }
    });
    child.stdin.on('error', () => {});
    send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

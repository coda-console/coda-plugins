import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export async function seatbeltAudit(processes) {
  const attempts = [];
  if (process.platform !== 'darwin') return { attempts, close: async () => {},
    spawn: processes.spawn.bind(processes) };

  const marker = 'coda-sealed-' + randomUUID();
  // Mark only our network denials, including calls in native descendants. Use the
  // live kernel log because these Sandbox events need not be persisted by logd.
  // Keep all outbound traffic denied. Only mark IP destinations: on macOS
  // agy also attempts addressless system sockets, which are not IP connections.
  const profile = `(version 1)
(debug deny)
(allow default)
(deny network-outbound)
(deny network-outbound (remote ip "*:*") (with message "${marker}"))
(allow network-outbound (remote ip "localhost:*") (remote unix-socket))`;
  const stream = processes.spawn('/usr/bin/log', ['stream', '--style', 'ndjson', '--predicate',
    `(process == "kernel" OR process == "logger") AND eventMessage CONTAINS "${marker}"`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = Promise.withResolvers();
  let stderr = '';
  stream.stderr.on('data', data => { stderr += data; });
  stream.on('error', ready.reject);
  stream.on('exit', () => ready.reject(new Error(stderr.trim() || 'Seatbelt 审计日志意外退出')));
  createInterface({ input: stream.stdout }).on('line', line => {
    if (!line.startsWith('{')) return;
    const { eventMessage } = JSON.parse(line);
    if (eventMessage === marker) ready.resolve();
    else if (eventMessage?.endsWith('\n' + marker)) attempts.push(eventMessage.split('\n')[0]);
  });
  // The stream prints its filter before subscribing. Wait for a log message to come back.
  const probe = setInterval(() => {
    try { execFileSync('/usr/bin/logger', [marker]); }
    catch (error) { ready.reject(error); }
  }, 50);
  const timer = setTimeout(() => ready.reject(new Error('Seatbelt 审计日志未能启动')), 5000);
  try { await ready.promise; }
  catch (error) {
    await processes.stop(stream);
    throw error;
  } finally {
    clearInterval(probe);
    clearTimeout(timer);
  }

  return { attempts, spawn: (file, args, options) => processes.spawn('/usr/bin/sandbox-exec', ['-p', profile, file, ...args], options),
    async close() {
      // logd delivers the child processes' last events asynchronously.
      await delay(250);
      if (stream.exitCode !== null || stream.signalCode !== null) throw new Error(stderr.trim() || 'Seatbelt 审计日志意外退出');
      await processes.stop(stream);
    } };
}

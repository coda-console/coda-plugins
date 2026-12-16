// Loaded into the lent adapter as Core runs it (layer-snapshot.test.mjs `lending`: NODE_OPTIONS=--import into
// agent/isolated-entry.mjs under Core's session host), to watch it without changing what it does. Each mark, with its time, goes
// to the file CODA_TEST_OBSERVE names: the SIGTERM it is sent and its exit; each line it logs; each program it starts (`started`,
// whatever starts it: spawn, execFile); each Layer it starts (`launch`, its arguments), the ACP methods written to it (`write`) and
// its end (`ended`); and, through observe-hooks.mjs, how each send of a
// prompt and the run's done settle. Only the entry is watched (the host's own node loads this too).
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { register, syncBuiltinESMExports } from 'node:module';

const file = process.env.CODA_TEST_OBSERVE;
if (file && process.argv[1]?.endsWith('/agent/isolated-entry.mjs')) {
  const mark = what => appendFileSync(file, JSON.stringify({ ...what, at: Date.now() }) + '\n');
  process.on('SIGTERM', () => mark({ signal: 'SIGTERM' }));
  process.on('exit', code => mark({ exit: code }));
  const log = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) mark({ log: line });
    return log(chunk, ...rest);
  };
  const { ChildProcess, spawn } = childProcess;
  const begin = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    mark({ started: options.file });
    return begin.call(this, options);
  };
  childProcess.spawn = (path, args, options) => {
    const child = spawn(path, args, options);
    if (args?.[0] !== 'guest') return child;
    mark({ launch: args, detached: options?.detached });
    child.once('close', (code, signal) => mark({ ended: { code, signal } }));
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...rest) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) mark({ write: JSON.parse(line).method ?? null });
      return write(chunk, ...rest);
    };
    return child;
  };
  syncBuiltinESMExports();
  register('./observe-hooks.mjs', import.meta.url);
}

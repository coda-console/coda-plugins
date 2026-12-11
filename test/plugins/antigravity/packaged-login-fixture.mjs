// Replace OS credential lookups in the entry only. The sealed child gets no preload.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const original = childProcess.execFile;
childProcess.execFile = function (command, args, options, callback) {
  if (command !== '/usr/bin/security' && command !== 'secret-tool') return original(command, args, options, callback);
  const broken = process.env.FAKE_KEYCHAIN === 'broken';
  const code = command === '/usr/bin/security' ? broken ? 36 : 44 : 1;
  queueMicrotask(() => callback(Object.assign(new Error('fake credential lookup'), { code, stderr: broken ? 'service not available' : '' })));
};
syncBuiltinESMExports();

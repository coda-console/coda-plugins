#!/usr/bin/env node
// The `coda/resource@1` record of the「好友借用」type, printed once: the quota of the Agents friends lend to this machine and
// share (`shareQuota`; every ordinary grant does, a packet grant never does). The module reads them from the lenders (a refresh bounded to 25 of the 30 seconds Coda allows) and answers
// with the very records it publishes itself (lib/borrowed-quota.mjs `projectResourceRecords`). A module that does not answer fails
// the command (exit 1, the reason on the last line of its standard error), which keeps the records Coda has.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
try {
  const { stdout } = await exec('coda', ['self', 'borrowed.refresh', JSON.stringify({ force: true })], { timeout: 25_000 });
  console.log(JSON.stringify(JSON.parse(stdout).records));
} catch (failure) {
  console.error(String(failure.stderr?.trim() || failure.message).replace(/\s+/g, ' '));
  process.exit(1);
}

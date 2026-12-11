import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { lockDir, withBookLock } from '../../../plugins/memory/lib/queue.mjs';
import { askParent, withLockRetrySignal } from './process-fixture.mjs';

const [stateDir, name, log] = process.argv.slice(2);
await withLockRetrySignal(join(lockDir(stateDir, name), '.lock'), () =>
  withBookLock(stateDir, name, async () => {
    appendFileSync(log, `enter ${process.pid}\n`);
    await askParent('entered', 'release');
    appendFileSync(log, `exit ${process.pid}\n`);
  }));
process.disconnect();

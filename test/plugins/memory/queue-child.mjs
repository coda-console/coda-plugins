import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectDir, withProjectLock } from '../../../plugins/memory/lib/queue.mjs';
import { askParent, withLockRetrySignal } from './process-fixture.mjs';

const [stateDir, projectId, log] = process.argv.slice(2);
await withLockRetrySignal(join(projectDir(stateDir, projectId), '.lock'), () =>
  withProjectLock(stateDir, projectId, async () => {
    appendFileSync(log, `enter ${process.pid}\n`);
    await askParent('entered', 'release');
    appendFileSync(log, `exit ${process.pid}\n`);
  }));
process.disconnect();

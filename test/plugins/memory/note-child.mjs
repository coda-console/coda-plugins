import { join } from 'node:path';
import { projectDir } from '../../../plugins/memory/lib/queue.mjs';
import { note } from '../../../plugins/memory/lib/service.mjs';
import { readSettings } from '../../../plugins/memory/lib/settings.mjs';
import { withLockRetrySignal } from './process-fixture.mjs';

const [repoDir, stateDir, projectId, writer, year, month, day] = process.argv.slice(2);
const now = new Date(Number(year), Number(month), Number(day), 0, 1);
const ctx = { repoDir, stateDir, projectId, settings: readSettings(), now };
const entries = await withLockRetrySignal(join(projectDir(stateDir, projectId), '.lock'), async () => {
  const written = [];
  for (let i = 0; i < 25; i++) {
    const text = `子进程 ${writer} 记录 ${i}`;
    const { id, date } = await note(ctx, { text });
    written.push({ id, date, text });
  }
  return written;
});
process.send({ type: 'written', entries }, error => {
  if (error) throw error;
  process.disconnect();
});

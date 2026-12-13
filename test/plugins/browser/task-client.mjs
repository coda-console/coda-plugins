// Independent provider connection for races and abrupt process exit.
import { openBrowserTasks } from '../../../plugins/browser/lib/browser-tasks.mjs';

process.once('message', ({ dir, facts, operation, args }) => {
  const store = openBrowserTasks(dir, { verify: () => facts });
  process.once('message', () => {
    const result = store[operation](null, ...args);
    process.send(result, () => process.exit(0)); // deliberately skip close()
  });
  process.send('ready');
});

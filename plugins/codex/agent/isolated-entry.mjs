import { reverseTools } from './isolated-tools.mjs';
import { startSealed } from './sealed-entry.mjs';

const [root, router] = process.argv.slice(2);
await startSealed({ root, createTools: root => reverseTools(root, router), label: '隔离 Codex',
  hint: 'This is a borrowed Coda session: there is no shell, file, patch, web or other built-in tool here. Act only through the tools this session provides.' });

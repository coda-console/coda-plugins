import { reverseTools } from './isolated-tools.mjs';
import { startSealed } from './sealed-entry.mjs';

const [root, router] = process.argv.slice(2);
await startSealed({ root, createTools: root => reverseTools(root, router), label: '隔离 Codex',
  isolated: true, hint: '使用本会话提供的工具。' });

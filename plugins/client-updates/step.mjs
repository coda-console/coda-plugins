import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const coda = (...args) => JSON.parse(execFileSync('coda', args, { encoding: 'utf8' }));
const { id, target, clients } = coda('self', 'target');
const outputs = process.argv[2] === 'publish'
  ? coda('call', 'client-updates/target@1', id, 'publish', process.env.PAYLOAD)
  : { target: JSON.stringify(target), clients: JSON.stringify(clients) };
for (const [key, value] of Object.entries(outputs)) appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');

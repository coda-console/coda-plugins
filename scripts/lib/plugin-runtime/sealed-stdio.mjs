import { createInterface } from 'node:readline';

const [url] = process.argv.slice(2);
for await (const line of createInterface({ input: process.stdin })) {
  const reply = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: line });
  if (reply.status !== 202) process.stdout.write(await reply.text() + '\n');
}

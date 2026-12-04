import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ADDRESS } from './claude-proxy.mjs';

try {
  const address = await readFile(join(process.env.CODA_PLUGIN_STATE, ADDRESS), 'utf8');
  const socket = createConnection(address.trim());
  const finish = () => socket.destroy();
  process.once('SIGTERM', finish);
  process.once('SIGINT', finish);
  await Promise.race([pipeline(process.stdin, socket), pipeline(socket, process.stdout)]);
  finish();
} catch {
  process.stderr.write('本机好友 Claude 网关未运行，请检查好友插件是否已更新并启用。\n');
  process.exitCode = 1;
}

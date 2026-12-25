// The private socket of this machine's Feishu account service (lib/remote.mjs): `feishu-cli` (lib/cli-runner.mjs) asks it for a
// lease of the account it routes to, `{ op: 'lease', account?, identity? }`, or for what `auth status` shows, `{ op: 'status',
// account?, identity? }` (`account` left out when the directory says nothing of it, '' when it resolved `feishu.account` to none;
// `identity` one of wire.mjs `IDENTITIES`, the account's default when left out), so that nothing but this process talks to the host. One JSON object a line each way. The socket is in a short directory of
// its own (0700) under the system's temporary one (a state directory may be too long for a socket's path) and is 0600;
// `ipc.json` in the state directory says where it is (0600, written whole at once). Nothing is printed of what passes.
import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IDENTITIES, MAX_LINE, said, toJSON } from './wire.mjs';

export const ADDRESS = 'ipc.json';
const DOWN = '这台机器的飞书插件没有运行：请在 Coda 的插件页确认飞书插件已启用';
const CUT = '这台机器的飞书插件中途断开了';
const bad = () => said('请求不对', 'invalid_input');

export class AccountIpcServer {
  // `target`: what answers, `lease(account?, identity)` and `status(account?, identity)`.
  constructor(stateDir, target) { this.stateDir = stateDir; this.target = target; this.connections = new Set(); }
  get address() { return join(this.stateDir, ADDRESS); }
  async start() {
    this.dir = await mkdtemp(join(tmpdir(), 'coda-feishu-'));
    this.socket = join(this.dir, 's.sock');
    this.server = createServer(connection => this.serve(connection));
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.socket, resolve); });
    chmodSync(this.socket, 0o600);
    const written = `${this.address}.${randomBytes(6).toString('hex')}`;
    try { writeFileSync(written, JSON.stringify({ socket: this.socket }), { mode: 0o600, flag: 'wx' }); renameSync(written, this.address); }
    finally { rmSync(written, { force: true }); }
  }
  // `ipc.json` goes too, unless the next generation of the module wrote its own already.
  async stop() {
    for (const connection of this.connections) connection.destroy();
    if (this.server?.listening) await new Promise(resolve => this.server.close(resolve));
    if (!this.dir) return;
    let named = null;
    try { named = JSON.parse(readFileSync(this.address, 'utf8')).socket; } catch {}
    if (named === this.socket) rmSync(this.address, { force: true });
    await rm(this.dir, { recursive: true, force: true });
    this.dir = null;
  }
  serve(connection) {
    this.connections.add(connection);
    connection.on('close', () => this.connections.delete(connection));
    connection.on('error', () => {});
    connection.setEncoding('utf8');
    let buffer = '', queue = Promise.resolve(), over = false;
    const write = answer => { if (connection.writable) connection.write(`${JSON.stringify(answer)}\n`); };
    // A line past the limit is not read: what was asked before it is answered, then this is said and the connection ends.
    const refuse = () => {
      over = true;
      queue = queue.then(() => { write({ error: { code: 'too_large', message: '请求太长' } }); connection.end(); });
    };
    connection.on('data', data => {
      if (over) return;
      buffer += data;
      for (let at; (at = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (Buffer.byteLength(line) > MAX_LINE) return refuse();
        queue = queue.then(async () => write(await this.answer(line)));
      }
      if (Buffer.byteLength(buffer) > MAX_LINE) refuse();
    });
  }
  async answer(line) {
    try {
      let request;
      try { request = JSON.parse(line); } catch { throw bad(); }
      const { op, account, identity = 'default' } = request ?? {};
      if ((account !== undefined && typeof account !== 'string') || !IDENTITIES.includes(identity)) throw bad();
      if (op === 'lease') return { result: await this.target.lease(account, identity) };
      if (op === 'status') return { result: await this.target.status(account, identity) };
      throw bad();
    } catch (error) {
      return { error: error?.safe ? toJSON(error) : { code: 'internal', message: '飞书账号服务出错' } };
    }
  }
}

// One request and its answer, to the service of this machine; a failure is thrown as `said`, with the service's words.
export async function ipcRequest(stateDir, payload, { timeoutMs = 60_000 } = {}) {
  let socket;
  try { socket = JSON.parse(readFileSync(join(stateDir, ADDRESS), 'utf8')).socket; } catch { throw said(DOWN, 'service_down'); }
  const answer = await new Promise((resolve, reject) => {
    const connection = createConnection(socket), timer = setTimeout(() => connection.destroy(new Error('超时')), timeoutMs);
    let buffer = '', connected = false;
    connection.setEncoding('utf8');
    connection.on('connect', () => { connected = true; connection.write(`${JSON.stringify(payload)}\n`); });
    connection.on('data', data => {
      buffer += data;
      const at = buffer.indexOf('\n');
      if (at >= 0) { clearTimeout(timer); connection.end(); try { resolve(JSON.parse(buffer.slice(0, at))); } catch { reject(said(CUT, 'cut')); } }
    });
    connection.on('error', error => {
      clearTimeout(timer);
      reject(error.message === '超时' ? said('这台机器的飞书插件没有及时回答', 'timeout') : connected ? said(CUT, 'cut') : said(DOWN, 'service_down'));
    });
    connection.on('close', () => { clearTimeout(timer); reject(connected ? said(CUT, 'cut') : said(DOWN, 'service_down')); });
  });
  if (!answer?.error) return answer?.result;
  throw said(typeof answer.error.message === 'string' ? answer.error.message : '飞书账号服务出错', answer.error.code);
}

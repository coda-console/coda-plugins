// The private socket of this machine's Codex account service (the hub in host mode, the consumer in remote mode): the agent's
// bridge and the plugin's scripts ask it for the chosen account and its tokens, so that nothing but this process reads the managed
// accounts or talks to the centre. One JSON object a line each way. The socket is in a directory of its own (0700) and is 0600;
// `agent-socket` in the state directory says where it is, as a whole file at once. Nothing is printed of what passes.
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_LINE, asFault, restoreFault, said } from './wire.mjs';

export const ADDRESS = 'agent-socket';
const DOWN = '这台机器的 Codex 账号服务没有运行：请在 Codex 插件设置里选择「账号托管」的模式';
const CUT = '这台机器的 Codex 账号服务中途断开了，请求可能已经送达';
// A request that found no service to ask (its socket is not there or not listening): nothing was sent, so what asked may be done
// another way. Not one that was sent and then cut off, timed out or badly answered: that may have been done.
export const isDown = error => error?.code === 'service_down';
const bad = () => said('请求不对', 'invalid_input');

export class AccountIpcServer {
  // `target`: what answers: selected, lease, reportFault, status, and where it keeps them, quota, invalidateQuota, forget.
  constructor(stateDir, target, { refreshQuota = () => target.refreshQuota() } = {}) {
    this.stateDir = stateDir; this.target = target; this.refreshQuota = refreshQuota; this.connections = new Set();
  }
  async start() {
    this.dir = await mkdtemp(join(tmpdir(), 'coda-codex-'));
    this.socket = join(this.dir, 'agent.sock');
    this.server = createServer(connection => this.serve(connection));
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.socket, resolve); });
    await chmod(this.socket, 0o600);
    // A whole file at once: a reader never sees half a path.
    const address = join(this.stateDir, ADDRESS), written = `${address}.${randomBytes(6).toString('hex')}`;
    await writeFile(written, this.socket, { mode: 0o600 });
    await rename(written, address);
  }
  // The address file stays: the next generation of the module may have written its own already.
  async stop() {
    for (const connection of this.connections) connection.destroy();
    if (this.server?.listening) await new Promise(resolve => this.server.close(resolve));
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }
  serve(connection) {
    this.connections.add(connection);
    connection.on('close', () => this.connections.delete(connection));
    connection.on('error', () => {});
    connection.setEncoding('utf8');
    let buffer = '', queue = Promise.resolve(), over = false;
    const write = answer => { if (connection.writable) connection.write(`${JSON.stringify(answer)}\n`); };
    // A request past the limit, whole or in part, is not read, let alone done: what was asked before it is answered first, then
    // this is said and the connection ends. The same whichever way the bytes came.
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
    let request;
    try { request = JSON.parse(line); } catch { return { error: { code: 'invalid_input', message: '请求不对' } }; }
    try { return { result: await this.run(request) ?? null }; } catch (error) {
      if (error?.safe) return { error: { code: error.code ?? 'unavailable', message: error.message } };
      return { error: asFault(error).toJSON() };
    }
  }
  async run({ op, account, refresh, rejectedGeneration, force, ...info } = {}) {
    const { target } = this, need = method => { if (typeof target[method] !== 'function') throw said('这台机器的账号托管模式不支持这个操作', 'unsupported'); };
    const plain = value => { if (typeof value !== 'string' || !value) throw bad(); return value; };
    switch (op) {
      case 'credentialState': need('credentialState'); return target.credentialState();
      case 'selected': need('selected'); return target.selected();
      case 'lease': need('lease'); return target.lease(plain(account), { refresh: Boolean(refresh), rejectedGeneration });
      case 'reportFault': need('reportFault'); return target.reportFault(info);
      case 'status': need('status'); return target.status();
      case 'refresh-quota': return this.refreshQuota();
      case 'quota': need('quota'); return target.quota(plain(account), { force: Boolean(force) });
      case 'invalidate': need('invalidateQuota'); return target.invalidateQuota(account === undefined ? undefined : plain(account));
      case 'forget': need('forget'); return target.forget(plain(account));
      default: throw bad();
    }
  }
}

// One request and its answer, to the service of this machine; a failure comes back as the error it was (a `Fault` of its kind).
export async function ipcRequest(stateDir, payload, { timeoutMs = 60_000 } = {}) {
  let socket;
  try { socket = (await readFile(join(stateDir, ADDRESS), 'utf8')).trim(); } catch { throw said(DOWN, 'service_down'); }
  const answer = await new Promise((resolve, reject) => {
    const connection = createConnection(socket), timer = setTimeout(() => connection.destroy(new Error('超时')), timeoutMs);
    let buffer = '', connected = false;
    connection.setEncoding('utf8');
    connection.on('connect', () => { connected = true; connection.write(`${JSON.stringify(payload)}\n`); });
    connection.on('data', data => {
      buffer += data;
      const at = buffer.indexOf('\n');
      if (at >= 0) { clearTimeout(timer); connection.end(); try { resolve(JSON.parse(buffer.slice(0, at))); } catch { reject(said(CUT)); } }
    });
    connection.on('error', error => { clearTimeout(timer); reject(error.message === '超时' ? said('这台机器的 Codex 账号服务没有及时回答') : connected ? said(CUT) : said(DOWN, 'service_down')); });
    connection.on('close', () => { clearTimeout(timer); reject(connected ? said(CUT) : said(DOWN, 'service_down')); });
  });
  if (!answer.error) return answer.result;
  throw restoreFault(answer.error) ?? said(typeof answer.error.message === 'string' ? answer.error.message : '账号服务出错', answer.error.code);
}

// Tells the service of this machine what changed, if it runs: the change is made either way, so a failure is not told.
export async function tell(stateDir, payload) {
  try { await ipcRequest(stateDir, payload, { timeoutMs: 10_000 }); } catch {}
}

// The account source the agent's bridge takes (agent/accounts.mjs): the chosen account, and its lease of tokens (`{ tokens, generation,
// expiresAt }`), from the service of this machine.
export function createIpcAccountSource(stateDir, options) {
  const ask = payload => ipcRequest(stateDir, payload, options);
  return {
    credentialState: () => ask({ op: 'credentialState' }),
    selected: () => ask({ op: 'selected' }),
    tokens: (account, { refresh = false, rejectedGeneration } = {}) => ask({ op: 'lease', account, refresh, rejectedGeneration }),
    reportFault: info => ask({ op: 'reportFault', ...info }),
    close() {},
  };
}

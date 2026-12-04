import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

export const MAX_BYTES = 512 * 1024;
const text = { type: 'string' };
const schema = (required, properties) => ({ type: 'object', required, properties, additionalProperties: false });
const tools = [
  { name: 'read_file', description: 'Read a UTF-8 file in the controller project.', inputSchema: schema(['path'], { path: text }) },
  { name: 'write_file', description: 'Write a UTF-8 file in the controller project.', inputSchema: schema(['path', 'text'], { path: text, text }) },
  { name: 'bash', description: 'Run an approved Bash command in the controller project.', inputSchema: schema(['command'], { command: text, cwd: text }) },
];

async function within(root, path, parent = false) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\0')) throw new Error('请使用项目内相对路径');
  const here = resolve(root, path);
  const inside = to => {
    const rel = relative(root, to);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  };
  if (!inside(here)) throw new Error('路径不在主控项目内');
  const checked = await realpath(parent ? dirname(here) : here);
  if (!inside(checked)) throw new Error('路径不在主控项目内');
  return parent ? resolve(checked, relative(dirname(here), here)) : checked;
}

export async function workspaceServer(root, approve, signal, signalOf, runShell) {
  const path = '/' + randomUUID();
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== path) return response.writeHead(404).end();
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    let active = AbortSignal.any([signal, stop.signal]);
    try {
      const message = JSON.parse(await limited(request, MAX_BYTES));
      if (message.id === undefined) return response.writeHead(202).end();
      let result, error;
      if (message.method === 'initialize') result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'coda-workspace', version: '1' } };
      else if (message.method === 'tools/list') result = { tools };
      else if (message.method === 'ping') result = {};
      else if (message.method === 'tools/call') {
        active = AbortSignal.any([active, signalOf()]);
        try {
          const value = await call(root, message.params, approve, active, runShell);
          result = { content: [{ type: 'text', text: value }] };
        } catch (e) { result = { isError: true, content: [{ type: 'text', text: e.message }] }; }
      } else error = { code: -32601, message: '工具服务不支持该操作' };
      if (active.aborted) return response.destroy();
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...(error ? { error } : { result }) }));
    } catch { response.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: 'http://127.0.0.1:' + server.address().port + path,
    close() { server.closeAllConnections(); server.close(); } };
}

async function call(root, { name, arguments: input }, approve, signal, runShell) {
  signal.throwIfAborted();
  if (name === 'read_file') {
    const path = await within(root, input?.path);
    const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('仅支持 512 KiB 以内的文本文件');
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      const { bytesRead } = await fd.read(bytes);
      if (bytesRead > MAX_BYTES || bytes.subarray(0, bytesRead).includes(0)) throw new Error('仅支持 512 KiB 以内的文本文件');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
    } finally { await fd.close(); }
  }
  if (name === 'write_file') {
    if (typeof input?.text !== 'string' || Buffer.byteLength(input.text) > MAX_BYTES) throw new Error('仅支持 512 KiB 以内的文本文件');
    const path = await within(root, input.path, true);
    const previous = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (previous && !previous.isFile()) throw new Error('只允许写普通文件');
    const temporary = join(dirname(path), '.coda-write-' + randomUUID());
    try {
      signal.throwIfAborted();
      await writeFile(temporary, input.text, { mode: 0o600, flag: 'wx', signal });
      await chmod(temporary, previous ? previous.mode & 0o777 : 0o644);
      signal.throwIfAborted();
      await rename(temporary, path);
      return '已写入主控项目';
    } finally { await rm(temporary, { force: true }); }
  }
  if (name === 'bash') {
    const command = input?.command, cwd = await within(root, input?.cwd ?? '.');
    if (typeof command !== 'string' || !command.trim() || Buffer.byteLength(command) > 32768) throw new Error('命令为空或过长');
    const execute = async () => {
      signal.throwIfAborted();
      if (await within(root, input?.cwd ?? '.') !== cwd) throw new Error('主控工作目录已变化');
      signal.throwIfAborted();
      return shell(command, cwd, signal);
    };
    if (runShell) return runShell(command, cwd, signal, execute);
    if (!await approve(command, cwd, signal)) throw new Error('主控拒绝了 Shell 命令');
    return execute();
  }
  throw new Error('工具没有授权');
}

async function shell(command, cwd, signal) {
  const child = spawn('/bin/bash', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const kill = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  const output = [];
  let size = 0;
  const collect = chunk => {
    const space = MAX_BYTES - size;
    if (space > 0) output.push(chunk.subarray(0, space));
    size += chunk.length;
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  signal.addEventListener('abort', kill, { once: true });
  const timeout = setTimeout(kill, 110_000);
  try {
    const { code, stopped } = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => kill());
      child.once('close', (code, stopped) => resolve({ code, stopped }));
    });
    signal.throwIfAborted();
    return JSON.stringify({ exitCode: code, signal: stopped, output: Buffer.concat(output).toString('utf8'), truncated: size > MAX_BYTES });
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', kill); }
}

export async function limited(stream, limit) {
  let size = 0;
  const parts = [];
  for await (const chunk of stream ?? []) {
    size += chunk.length;
    if (size > limit) throw new Error('MCP 消息过大');
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

// A project machine's workspace files as the lender's adapter reaches them through CODA_ISOLATED_MCP, in the shape of the
// backend's `coda.workspace-files` server (coda backend 9594e20, remote-mcp-files.mjs behind isolated-adapter.mjs
// isolatedCallback): `files__<op>` tool calls answered with their result fields or `{ error }`, each with the authorization
// generation it was made under, as JSON text. In memory. The test sets the mode (safe: read-only attributes, writes EROFS), whether
// a turn is going (none: EACCES), revokes (generation + 1, every call ESTALE as an authorization that lapsed), changes a file
// as another writer would (`change`), and holds calls (`hold`).
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { callbackForward } from '../../../plugins/antigravity/agent/callback.mjs';

export const FILES_SERVER = 'coda.workspace-files';
const PAGE_BYTES = 60 * 1024;
// What changes nothing on the project machine; in safe mode anything else is refused before it runs.
const READS = new Set(['stat', 'readdir', 'read', 'upload']);

class Failure extends Error {
  constructor(code, message) { super(code); this.code = code; this.reason = message; }
}
const fail = (code, message) => { throw new Failure(code, message); };

export async function fakeProject(t, files = {}) {
  const nodes = new Map([['', { type: 'dir', mode: 0o755 }]]);
  let generation = 1, revisions = 0;
  const uploads = new Map();
  const project = {
    mode: 'full', turn: true, revoked: false, calls: [], cancelled: [], largest: 0,
    // Called with each tool call before it is answered: what it returns is awaited (an approval held), a change made.
    hold: async () => {},
    url: '',
    setMode(mode) { project.mode = mode; generation++; },
    revoke() { project.revoked = true; generation++; },
    change(path, content) { Object.assign(nodes.get(path), { data: Buffer.from(content), revision: revision() }); },
    bytes: path => nodes.get(path)?.data,
    content: path => nodes.get(path)?.data?.toString(),
    get generation() { return generation; },
  };
  // A file's revision is never given again; its version is that revision as of the generation it is told in.
  const revision = () => `r${++revisions}`;
  const file = (path, content, mode = 0o644) => nodes.set(path, { type: 'file', mode, data: Buffer.from(content), revision: revision() });
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) nodes.set(parts.slice(0, i).join('/'), { type: 'dir', mode: 0o755 });
    file(path, content);
  }
  const attr = node => ({ type: node.type, size: node.type === 'file' ? node.data.length : 0, mode: node.mode, mtime: 0,
    version: node.type === 'file' ? `${generation}:${node.revision}` : '', ...project.mode === 'safe' ? { readOnly: true } : {} });
  const parent = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  function reach(path) {
    if (path !== '' && nodes.get(parent(path))?.type !== 'dir') fail(nodes.has(parent(path)) ? 'ENOTDIR' : 'ENOENT');
    return nodes.get(path) ?? fail('ENOENT');
  }
  // The revision a version of this generation names; of another, it is stale.
  const named = version => typeof version === 'string' && version.startsWith(`${generation}:`) ? version.slice(`${generation}:`.length) : fail('ESTALE');
  const children = path => [...nodes.keys()].filter(name => name !== '' && parent(name) === path).sort();

  const ops = {
    stat: ({ path }) => ({ attr: attr(reach(path)) }),
    readdir: ({ path, cookie, limit }) => {
      if (reach(path).type !== 'dir') fail('ENOTDIR');
      const entries = [];
      let size = 0, next = '';
      for (const name of children(path).filter(name => name.slice(path ? path.length + 1 : 0) > cookie)) {
        const entry = { name: name.slice(path ? path.length + 1 : 0), attr: attr(nodes.get(name)) };
        size += JSON.stringify(entry).length + 1;
        if (entries.length === limit || size > PAGE_BYTES) { next = entries.at(-1).name; break; }
        entries.push(entry);
      }
      return { entries, cookie: next };
    },
    read: ({ path, version, offset, length }) => {
      const node = nodes.get(path);
      if (!node) fail('ESTALE');
      if (node.type !== 'file') fail('EISDIR');
      if (node.revision !== named(version)) fail('ESTALE');
      return { size: node.data.length, data: node.data.subarray(offset, offset + length).toString('base64') };
    },
    create: ({ path, mode, exclusive }) => {
      const node = nodes.get(path);
      if (node) {
        if (exclusive) fail('EEXIST');
        if (node.type === 'dir') fail('EISDIR');
        return { attr: attr(node), created: false };
      }
      reach(parent(path));
      file(path, '', mode);
      return { attr: attr(nodes.get(path)), created: true };
    },
    upload: ({ upload, data }) => {
      const id = upload ?? String(uploads.size + 1);
      uploads.set(id, [...uploads.get(id) ?? [], Buffer.from(data, 'base64')]);
      return { upload: id, received: Buffer.concat(uploads.get(id)).length };
    },
    commit: ({ path, base, size, segments, length, upload, data }) => {
      const bytes = Buffer.concat([...upload ? uploads.get(upload) ?? fail('EINVAL') : [], Buffer.from(data ?? '', 'base64')]);
      uploads.delete(upload);
      if (bytes.length !== length) fail('EINVAL');
      const node = nodes.get(path);
      if (!node) fail('ESTALE');
      if (node.type !== 'file') fail('EISDIR');
      if (node.revision !== named(base)) fail('CONFLICT');
      const next = Buffer.alloc(size);
      node.data.copy(next, 0, 0, Math.min(size, node.data.length));
      let at = 0;
      for (const [offset, each] of segments) { bytes.copy(next, offset, at, at + each); at += each; }
      Object.assign(node, { data: next, revision: revision() });
      return { attr: attr(node) };
    },
    truncate: ({ path, size }) => {
      const node = reach(path);
      Object.assign(node, { data: Buffer.concat([node.data, Buffer.alloc(Math.max(0, size - node.data.length))]).subarray(0, size), revision: revision() });
      return { attr: attr(node) };
    },
    mkdir: ({ path, mode }) => {
      if (nodes.has(path)) fail('EEXIST');
      if (reach(parent(path)).type !== 'dir') fail('ENOTDIR');
      nodes.set(path, { type: 'dir', mode });
      return { attr: attr(nodes.get(path)) };
    },
    unlink: ({ path }) => {
      if (reach(path).type === 'dir') fail('EPERM');
      nodes.delete(path);
      return {};
    },
    rmdir: ({ path }) => {
      if (path === '') fail('EBUSY');
      if (reach(path).type !== 'dir') fail('ENOTDIR');
      if (children(path).length) fail('ENOTEMPTY');
      nodes.delete(path);
      return {};
    },
    rename: ({ from, to }) => {
      reach(from);
      reach(parent(to));
      for (const name of [...nodes.keys()].filter(name => name === from || name.startsWith(from + '/'))) {
        nodes.set(to + name.slice(from.length), nodes.get(name));
        nodes.delete(name);
      }
      return {};
    },
  };

  const server = createServer(async (request, response) => {
    const body = await text(request);
    project.largest = Math.max(project.largest, Buffer.byteLength(body));
    const { id, method, params } = JSON.parse(body);
    const name = params?.name ?? '', op = name.replace(/^files__/, ''), args = params?.arguments ?? {};
    if (request.url !== `/callback/${FILES_SERVER}` || method !== 'tools/call' || !ops[op])
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: '工具没有授权' } }));
    const { data: _, ...shown } = args;
    project.calls.push({ op, ...shown });
    // A call cancelled while it is held (as for an approval) is not run.
    let answered = false, gone = false;
    response.once('close', () => { if (!answered) { gone = true; project.cancelled.push({ op, ...shown }); } });
    let result, isError = false;
    try {
      if (project.revoked) fail('ESTALE', '连接或授权已失效');
      if (!project.turn) fail('EACCES', '工具调用没有活动轮次');
      if (project.mode === 'safe' && !READS.has(op)) fail('EROFS', '项目机是只读（safe）档位，不允许写入或答复卡片；只能用 handUp: true 把卡片交回上一层');
      await project.hold(op, shown);
      if (gone) return;
      result = { ...ops[op](args), generation };
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      isError = true;
      result = { error: error.code, generation, ...error.reason ? { message: error.reason } : {} };
    }
    answered = true;
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: { ...isError ? { isError } : {}, content: [{ type: 'text', text: JSON.stringify(result) }] } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  project.url = `http://127.0.0.1:${server.address().port}/callback`;
  return project;
}

// openRun's `forward` as the Core isolated entry makes it (agent/isolated-entry.mjs).
export const forwardTo = callback => callbackForward(callback, new AbortController().signal);

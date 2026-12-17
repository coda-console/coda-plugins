import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { json, loopback, readJson } from './sealed-http.mjs';

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
function chunk(name, data = Buffer.alloc(0)) {
  const body = Buffer.concat([Buffer.from(name), data]), header = Buffer.alloc(4), footer = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  footer.writeUInt32BE(crc32(body));
  return Buffer.concat([header, body, footer]);
}

function png(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const width = size * 3 + 1, pixels = randomBytes(width * size);
  for (let row = 0; row < size; row++) pixels[row * width] = 0;
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND')]).toString('base64');
}

export const textBlock = text => ({ type: 'text', text });
export const imageBlock = data => ({ type: 'image', mimeType: 'image/png', data });

const spec = (name, description, key) => ({
  name, description, inputSchema: { type: 'object', properties: { [key]: { type: 'string' } }, required: [key] },
});
export const original = [spec('tool_a', 'Return fixture images', 'key'), spec('tool_b', 'Return a fixture error', 'key')];
export const revised = [spec('tool_b', 'Revised fixture error', 'changed'), spec('tool_c', 'New fixture tool', 'key')];
export const named = spec('named_probe', 'Named fixture service', 'key');
export const services = ['workspace', 'coda-fixture'];

const SLOW_LIST_MS = 80;

// `named` makes the named service unavailable: `transient` fails its first `initialize` and its first `tools/list` once each, and
// answers the first list that succeeds late; `outage` fails everything it is asked. `unready.refused` counts the 503s answered,
// `unready.listed` the tool lists answered (counted before one is answered, so no one has the answer before it is counted).
export async function mcpFixture({ packaged, named: fault, business = false, combined = false, projectEnvironment }) {
  const calls = [], forbidden = [], unready = { refused: 0, listed: 0 }, failed = new Set();
  const images = { prompt: png(96), small: png(1), large: png(96) };
  const success = { content: [textBlock('sealed fixture success'), imageBlock(images.small), imageBlock(images.large)] };
  const failure = { isError: true, content: [textBlock('sealed fixture error')] };
  let tools = original;
  const names = business || combined ? services.slice(1) : services;
  const primary = names[0];
  const toolName = (server, name) => server === 'workspace' && !packaged ? 'workspace__' + name : name;
  const server = await loopback(async (req, res, path) => {
    const route = path.replace(/\/$/, '');
    if (projectEnvironment && route === '/mcp/coda.workspace-files') {
      const { id, method } = await readJson(req);
      if (method !== 'initialize') forbidden.push(method);
      return json(res, { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', _meta: { coda: { projectEnvironment } } } });
    }
    if (business && route === '/mcp') {
      forbidden.push(`workspace ${req.method}`);
      return res.writeHead(404).end();
    }
    if (route === '/mcp' && req.method === 'GET') return json(res, names);
    const name = route === '/mcp' ? 'workspace' : /^\/mcp\/([\w-]+)$/.exec(route)?.[1].replaceAll('_', '-');
    if (!services.includes(name) || req.method !== 'POST') return res.writeHead(405).end();
    const { id, method, params } = await readJson(req);
    const reply = result => json(res, { jsonrpc: '2.0', id, result });
    if (/^(resources|prompts)\//.test(method)) forbidden.push(`${name} ${method}`);
    if (name === 'coda-fixture' && (fault === 'outage' || fault === 'transient' && ['initialize', 'tools/list'].includes(method) && !failed.has(method))) {
      failed.add(method);
      unready.refused++;
      return res.writeHead(503).end();
    }
    if (id === undefined) return res.writeHead(202).end('null');
    if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name, version: '1' } });
    if (method === 'ping') return reply({});
    if (method === 'tools/list') {
      if (name === 'coda-fixture') {
        if (fault === 'transient' && !unready.listed) await delay(SLOW_LIST_MS);
        unready.listed++;
      }
      const listed = name === primary ? tools.map(tool => ({ ...tool, name: combined && !business
        ? 'workspace__' + tool.name : toolName(name, tool.name) })) : [];
      if (name === 'coda-fixture') listed.push(named);
      return reply({ tools: listed });
    }
    if (method === 'tools/call') {
      const tool = params.name.replace(/^workspace__/, '');
      calls.push({ server: name, tool, args: params.arguments });
      if (name === primary && tools === revised && tool === 'tool_c') return reply({ content: [textBlock('added fixture')] });
      if (name === primary && tools.some(spec => spec.name === tool)) return reply(tool === 'tool_a' ? success : failure);
      if (name === 'coda-fixture' && tool === named.name) return reply({ content: [textBlock('named fixture')] });
      return reply({ isError: true, content: [textBlock('Tool is no longer available')] });
    }
    return json(res, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Only MCP tools are available' } });
  });
  return { ...server, primary, names, images, success, failure, calls, forbidden, unready, url: server.url + '/mcp', revise() { tools = revised; } };
}

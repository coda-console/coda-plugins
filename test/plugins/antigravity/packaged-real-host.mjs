import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

export function toolResult({ name, arguments: { kind = name } }, images) {
  const result = { content: [{ type: 'text', text: 'MCP_RESULT_' + kind }] };
  if (kind === 'error') result.isError = true;
  if (images[kind]) result.content.push({ type: 'image', data: images[kind], mimeType: 'image/png' });
  return result;
}

export async function host(directory) {
  assert.equal(process.env.CODA_TOKEN, 'fixture-host-secret');
  const { tools, images } = JSON.parse(readFileSync(join(directory, 'host.json'), 'utf8'));
  const shape = process.argv[2] === 'mcp-shim' ? 'dist' : 'source';
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method.startsWith('resources/'))
      appendFileSync(join(directory, 'host.ndjson'), JSON.stringify({ method }) + '\n');
    let result;
    if (method === 'initialize') {
      appendFileSync(join(directory, 'host.ndjson'), JSON.stringify({ shape }) + '\n');
      result = { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'coda', version: '1' } };
    } else if (method === 'tools/list') {
      result = { tools };
    } else if (method === 'tools/call') {
      appendFileSync(join(directory, 'host.ndjson'), JSON.stringify({ call: params }) + '\n');
      result = toolResult(params, images);
    } else continue;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  }
}

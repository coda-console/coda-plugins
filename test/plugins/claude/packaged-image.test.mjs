// An image prompt of a packaged session, by the real Claude Code (the plugin's locked SDK) against a local Anthropic API: the
// request it makes carries the image as a native image block, and no tool of Claude's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { resolveFrom } from '../plugin.mjs';

const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC';
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
// A large photo-sized PNG, the same every run: 8-bit RGB, its rows unfiltered, in one IDAT chunk.
function largePng(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]), framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0); body.copy(framed, 4); framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
  const row = 1 + width * 3, pixels = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) for (let x = 0, at = y * row + 1; x < width; x++, at += 3) {
    pixels[at] = x * 255 / width; pixels[at + 1] = y * 255 / height; pixels[at + 2] = (x ^ y) & 255;
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0))]).toString('base64');
}
// What the CLI needs of the host to run, and nothing that would send it elsewhere or into the host's state (ANTHROPIC_*,
// CLAUDE_CODE_*, CODA_*, ...).
const host = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|LANG|LC_\w+|USER|LOGNAME|SHELL|SYSTEMROOT|TZ)$/i.test(name)));

test('the real Claude Code sends the images of a packaged session\'s prompts, small or large, as image blocks, with no native tools', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'coda-claude-image-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), cwd = join(root, 'cwd');
  await mkdir(config); await mkdir(cwd);
  const messages = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (!/^\/v1\/messages/.test(request.url) || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(body);
    messages.push(payload);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: payload.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'pong' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const session = new ClaudeSession({ sdk, environment: value => ({ ...value }),
    env: { ...host, HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: config, CODA_PLUGIN_STATE: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-api03-fake',
      CODA_AGENT_POLICY: 'packaged' } });
  t.after(() => session.close());
  await session.open({ cwd, mcpServers: [] });
  // The requests made for the prompt that says `said`: its last user message is that prompt.
  const asked = said => messages.map(payload => ({ payload, content: payload.messages?.findLast(message => message.role === 'user')?.content }))
    .filter(({ content }) => Array.isArray(content) && content.some(block => block.type === 'text' && block.text === said));
  const ended = await session.prompt({ prompt: [{ type: 'text', text: '这是什么？' }, { type: 'image', data: PNG, mimeType: 'image/png' }] });
  assert.equal(ended.stopReason, 'end_turn');
  const sent = asked('这是什么？');
  assert.ok(sent.length, JSON.stringify(messages).slice(0, 2000));
  for (const { payload, content } of sent) {
    const image = content.find(block => block.type === 'image');
    assert.equal(image.source.type, 'base64');
    assert.equal(image.source.media_type, 'image/png');
    assert.ok(image.source.data.length > 0);
    assert.deepEqual(payload.tools ?? [], []);
  }
  // A large image goes in as an image too, whatever Claude Code makes of its size.
  const large = largePng(2400, 1800);
  assert.equal((await session.prompt({ prompt: [{ type: 'text', text: '这张大图呢？' }, { type: 'image', data: large, mimeType: 'image/png' }] })).stopReason, 'end_turn');
  const sentLarge = asked('这张大图呢？');
  assert.ok(sentLarge.length, JSON.stringify(messages.at(-1)).slice(0, 2000));
  for (const { payload, content } of sentLarge) {
    const image = content.find(block => block.type === 'image');
    assert.equal(image?.source.type, 'base64', JSON.stringify(content).slice(0, 2000));
    assert.ok(IMAGE_TYPES.has(image.source.media_type), image.source.media_type);
    assert.ok(image.source.data.length > 0);
    assert.deepEqual(payload.tools ?? [], []);
  }
});

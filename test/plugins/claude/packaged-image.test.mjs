// An image prompt of a packaged session, by the real Claude Code (the plugin's locked SDK) against a local Anthropic API: the
// request it makes carries the image as a native image block, and no tool of Claude's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { resolveFrom } from '../plugin.mjs';

const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC';

test('the real Claude Code sends the image of a packaged session\'s prompt as an image block, with no native tools', { timeout: 120_000 }, async t => {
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
    env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-api03-fake', CODA_AGENT_POLICY: 'packaged' } });
  t.after(() => session.close());
  await session.open({ cwd, mcpServers: [] });
  const ended = await session.prompt({ prompt: [{ type: 'text', text: '这是什么？' }, { type: 'image', data: PNG, mimeType: 'image/png' }] });
  assert.equal(ended.stopReason, 'end_turn');
  const sent = messages.filter(payload => payload.messages?.some(message => JSON.stringify(message.content).includes('这是什么？')));
  assert.ok(sent.length, JSON.stringify(messages).slice(0, 2000));
  for (const payload of sent) {
    const content = payload.messages.findLast(message => message.role === 'user').content;
    const image = content.find(block => block.type === 'image');
    assert.equal(image.source.type, 'base64');
    assert.equal(image.source.media_type, 'image/png');
    assert.ok(image.source.data.length > 0);
    assert.deepEqual(payload.tools ?? [], []);
  }
});

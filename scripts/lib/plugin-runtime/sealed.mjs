import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentProcess, clientCapabilities, schemas } from '../../../test/helpers/agent.mjs';
import { bindTools } from './environment.mjs';
import { trapProxy } from './sealed-http.mjs';
import { imageBlock, mcpFixture, named, original, revised, services, textBlock } from './sealed-mcp.mjs';
import { hasImage, hasInstructions, META_TOOLS, modelFixture, modelIsFixture, outputFor, rawName, toolName } from './sealed-model.mjs';
import { seatbeltAudit } from './sealed-network.mjs';

const STDIO = fileURLToPath(new URL('./sealed-stdio.mjs', import.meta.url));
const TIMEOUT = 30_000;

function unverified(message) {
  return Object.assign(new Error(message), { unverified: true });
}

function checkToolUpdates(updates, tool, expected, calls) {
  const done = updates.find(update => ['completed', 'failed'].includes(update.status) && update.rawOutput !== undefined);
  assert.ok(done, `${tool} 缺少 ACP 工具终态或 rawOutput`);
  assert.equal(done.status, expected.isError ? 'failed' : 'completed', `${tool} 的 ACP 工具状态错误`);
  const input = [...updates].reverse().find(update => update.toolCallId === done.toolCallId && update.rawInput !== undefined)?.rawInput;
  assert.deepEqual(input?.arguments ?? input, { key: tool }, `${tool} 的 ACP rawInput 错误`);
  const output = done.rawOutput?.result ?? done.rawOutput;
  const content = output?.content ?? output;
  assert.ok(JSON.stringify(content).includes(expected.content[0].text), `${tool} 的 ACP rawOutput 缺少 MCP 结果`);
  assert.deepEqual(calls, [{ server: 'workspace', tool, args: { key: tool } }], `${tool} 的 MCP 调用错误`);
}

function checkOutput(phase, matches, error = false) {
  assert.ok(phase.id, '脚本模型没有发出工具调用');
  const output = phase.requests.map(request => outputFor(request, phase.id)).find(Boolean);
  assert.ok(output, '模型未收到对应的工具调用结果');
  const text = JSON.stringify(output);
  if (typeof matches === 'string') assert.ok(text.includes(matches), '模型工具结果缺少夹具返回内容');
  else assert.ok(matches.test(text), '模型未收到工具错误：' + text.slice(0, 400));
  if (output.type === 'tool_result') assert.equal(output.is_error ?? false, error);
  return output;
}

function imageResult(output, mcp, workspace, model) {
  for (const [name, label] of [['small', '小 PNG'], ['large', '>16 KiB PNG']]) {
    const data = mcp.images[name];
    if (hasImage(output, data)) model.pass('sealed.image.result', `${label} MCP 结果已内联到模型请求`);
    else {
      const text = JSON.stringify(output);
      // A runtime may replace an image with a local file reference; only accept a real file in the clean room.
      const area = dirname(workspace.cwd), root = realpathSync(area);
      const prefix = [area, root].map(path => RegExp.escape(path)).join('|');
      const paths = text.match(new RegExp(`(?:${prefix})/[^"<>]+?\\.png\\b`, 'g')) ?? [];
      const file = paths.filter(existsSync).map(file => realpathSync(file))
        .find(file => file.startsWith(root + '/') && readFileSync(file).equals(Buffer.from(data, 'base64')));
      assert.ok(file, `${label} MCP 结果既未内联也没有可核验的落盘引用`);
      model.pass('sealed.image.result', `${label} MCP 结果已落盘，MCP 资源读取由边界检查核验`);
    }
  }
}

function checkDeclarations(phase, contract, marker, meta, boundary) {
  if (!phase.requests.length) throw unverified('会话没有向本机模型夹具发出请求');
  const expected = new Map([...contract, named].map(tool => [tool.name, tool]));
  for (const { body, tools, ...request } of phase.requests) {
    assert.equal(body.model, request.expectedModel, '模型请求使用了非夹具模型');
    assert.ok(hasInstructions({ body, ...request }, marker), '开发者/系统消息缺少会话指令');
    const seen = new Set();
    for (const tool of tools) {
      const name = toolName(tool.name), spec = expected.get(name);
      const callable = request.api === 'responses' ? tool.type === 'function' : tool.type === undefined || tool.type === 'custom';
      if (callable && META_TOOLS.has(name)) { meta.add(rawName(tool)); continue; }
      if (!callable || !spec) {
        boundary.fail('sealed.native-tool', `模型收到未授权工具 ${rawName(tool)}`);
        continue;
      }
      seen.add(name);
      assert.equal(tool.description, spec.description, `${name} 的工具描述不符`);
      assert.deepEqual(tool.schema?.properties, spec.inputSchema.properties, `${name} 的参数表不符`);
      assert.deepEqual(tool.schema?.required, spec.inputSchema.required, `${name} 的必需参数不符`);
    }
    for (const name of expected.keys()) assert.ok(seen.has(name), `模型缺少工具 ${name}`);
  }
}

// The isolated entry can own a second process group. Snapshot the groups before
// closing stdin, while detached descendants are still linked to their parent.
function childGroups(pid) {
  const rows = execFileSync('/bin/ps', ['-eo', 'pid=,ppid=,pgid='], { encoding: 'utf8' }).trim().split('\n');
  const children = Map.groupBy(rows.map(row => row.trim().split(/\s+/).map(Number)), row => row[1]);
  const groups = new Set([pid]), pending = [pid];
  for (const parent of pending) {
    for (const [child, , group] of children.get(parent) ?? []) {
      groups.add(group);
      pending.push(child);
    }
  }
  return groups;
}

async function withProcess(context, workspace, { command, audit, boundary, mcpMeta }, run) {
  const updates = [];
  const { processes } = context;
  const proc = new AgentProcess({
    command, ...workspace, start: audit.spawn,
    onMessage({ method, id, params }) {
      if (method === 'session/update') updates.push(params.update);
      if (id === undefined) return;
      if (/^(fs|terminal)\//.test(method) || method === 'session/request_permission') {
        boundary.fail('sealed.callback', `Agent 发出越权 ACP 回调 ${method}`);
      }
      proc.respondError(id, -32601, 'Sealed runner does not provide host callbacks');
    },
  });

  const ask = async (method, params, schema, modelStage = false) => {
    const { jsonrpc, result, error } = await proc.request(method, params, { timeout: TIMEOUT });
    assert.equal(jsonrpc, '2.0', `${method} 返回了无效 JSON-RPC 版本`);
    if (error) {
      const reason = `${method} 返回 ${error.code}：${error.message}`;
      throw modelStage && error.code === -32000 ? unverified(reason) : new Error(reason);
    }
    assert.ok(schema ? schema.safeParse(result).success : result != null, `${method} 返回了无效结果`);
    return result;
  };
  try {
    const init = await ask('initialize', {
      protocolVersion: 1,
      clientCapabilities: { ...clientCapabilities(), fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      ...mcpMeta,
    }, schemas.zInitializeResponse, true);
    assert.equal(init.protocolVersion, 1);
    await run({ ask, updates, proc });
  } finally {
    let groups = proc.pid ? [proc.pid] : [];
    try { if (proc.pid) groups = childGroups(proc.pid); }
    finally {
      await proc.closeInput(3000);
      await processes.stop(proc.child);
      proc.child.stdout.destroy();
      proc.child.stderr.destroy();
      for (const group of groups) {
        try {
          process.kill(-group, 'SIGKILL');
          boundary.fail('sealed.process', `退出后仍有进程组 ${group}，已终止`);
        } catch (error) {
          // Darwin can return EPERM for a group whose leader has just exited.
          if (error.code !== 'ESRCH' && error.code !== 'EPERM') boundary.fail('sealed.process', `进程组 ${group}：${error.message}`);
        }
      }
    }
  }
}

async function checkEntry(context, agent, packaged, boundary, model) {
  const workspace = context.workspace({ cleanHome: true });
  const { env, cwd } = workspace, area = dirname(cwd);
  const tools = await bindTools(context, workspace);
  const required = context.manifest.contributes.agentTools?.[agent.id] ?? [];
  const missing = required.filter(name => !tools.get(name)?.file);
  if (missing.length) {
    for (const name of missing) boundary.fail('sealed.tool', `缺少必需工具 ${name}：${tools.get(name)?.problem ?? '清单未声明'}`);
    return;
  }
  const fixtures = [];
  const meta = new Set();
  try {
    const proxy = await trapProxy();
    fixtures.push(proxy);
    Object.assign(env, proxy.env);
    const mcp = await mcpFixture({ packaged });
    fixtures.push(mcp);
    const models = await modelFixture(env, context.settings, context.manifest.contributes.configuration?.properties ?? {}, area);
    fixtures.push(models);
    const marker = 'Coda sealed instructions ' + randomUUID();
    const mcpServers = packaged ? services.map(name => ({
      name, command: process.execPath, args: [STDIO, `${mcp.url}/${name}`], env: [],
    })) : [];
    const directory = join(area, 'session');
    mkdirSync(directory);
    if (packaged) Object.assign(env, { CODA_AGENT_POLICY: 'packaged', CODA_THREAD_ID: randomUUID(), CODA_SESSION_TMP: directory });
    else Object.assign(env, { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: mcp.url });
    const command = packaged ? agent.command : agent.isolated.command;
    // The isolated adapters negotiate named services at initialize or session open.
    const mcpMeta = packaged ? {} : { _meta: { coda: { friendMcpNames: services } } };
    const open = { cwd, mcpServers, systemPrompt: { mode: 'append', content: [textBlock(marker)] }, ...mcpMeta };
    const audit = await seatbeltAudit(context.processes);
    let sessionId, layer = boundary;

    async function session(recover) {
      await withProcess(context, workspace, { command, audit, boundary, mcpMeta }, async ({ ask, updates, proc }) => {
        const info = await ask(recover ? 'session/load' : 'session/new', recover ? { ...open, sessionId } : open,
          recover ? schemas.zLoadSessionResponse : schemas.zNewSessionResponse, !recover);
        if (recover) assert.ok(info.sessionId === undefined || info.sessionId === sessionId, '冷恢复返回了不同的会话 ID');
        else sessionId = info.sessionId;
        const catalog = info.configOptions?.find(option => option.category === 'model');
        const chosen = catalog ? catalog.options?.flatMap(item => item.options ?? [item]).find(item => modelIsFixture(item.value))?.value
          : info.models?.availableModels.find(item => modelIsFixture(item.modelId))?.modelId;
        if (!chosen) model.unverified('sealed.model', 'Agent 目录未公布本机 OpenAI Responses 或 Anthropic Messages 夹具模型');
        const mode = info.configOptions?.find(option => option.category === 'mode');
        if (agent.modes?.full) {
          const full = agent.modes.full;
          if (mode) {
            const changed = await ask('session/set_config_option', { sessionId, configId: mode.id, value: full });
            assert.equal(changed.configOptions?.find(option => option.id === mode.id)?.currentValue, full);
          } else await ask('session/set_mode', { sessionId, modeId: full });
          if (!recover) boundary.pass('sealed.mode', `可切换到 full 模式（${full}）`);
        }
        if (!chosen) return;
        layer = model;
        await (catalog
          ? ask('session/set_config_option', { sessionId, configId: catalog.id, value: chosen }, null, true)
          : ask('session/set_model', { sessionId, modelId: chosen }, null, true));

        const prompt = (text, data) => ask('session/prompt', {
          sessionId, prompt: [textBlock(text), ...(data ? [imageBlock(data)] : [])],
        }, schemas.zPromptResponse, models.requests.length === 0);
        async function turn(tool, data) {
          const phase = models.begin(tool);
          try {
            const result = await prompt('Sealed fixture turn for ' + tool, data);
            checkDeclarations(phase, recover ? revised : original, marker, meta, boundary);
            assert.equal(result.stopReason, 'end_turn');
            return phase;
          } finally { models.end(); }
        }
        if (recover) {
          const revoked = await turn('tool_a');
          layer = boundary;
          assert.equal(mcp.calls.filter(call => call.tool === 'tool_a').length, 0, '已撤权 tool_a 到达下游 MCP');
          boundary.pass('sealed.revocation', '冷恢复后脚本模型主动调用旧 tool_a，下游执行 0 次');
          layer = model;
          checkOutput(revoked, /unknown|unavailable|not (?:found|available|registered)|no (?:such|tool)|does not exist|unrecognized|unsupported call/i, true);
          model.pass('sealed.reload', '冷恢复请求撤掉 tool_a、更新 tool_b、加入 tool_c，旧工具调用返回错误');
          return;
        }

        const worked = await turn('tool_a', mcp.images.prompt);
        const { body } = worked.requests[0];
        const userMessages = (body.input ?? body.messages).filter(item => item.role === 'user');
        assert.ok(hasImage(userMessages, mcp.images.prompt), '>16 KiB 提示词 PNG 未进入模型请求');
        model.pass('sealed.image.prompt', '>16 KiB 提示词 PNG 已进入模型请求');
        imageResult(checkOutput(worked, mcp.success.content[0].text), mcp, workspace, model);
        layer = boundary;
        checkToolUpdates(updates.splice(0), 'tool_a', mcp.success, mcp.calls.splice(0));
        layer = model;
        const failed = await turn('tool_b');
        checkOutput(failed, mcp.failure.content[0].text, true);
        layer = boundary;
        checkToolUpdates(updates.splice(0), 'tool_b', mcp.failure, mcp.calls.splice(0));
        boundary.pass('sealed.tool.roundtrip', 'ACP rawInput/rawOutput 与 MCP 成功及失败结果一致');
        model.pass('sealed.tool.result', '模型收到成功内容和工具错误');

        const entered = Promise.withResolvers(), closed = Promise.withResolvers();
        const phase = models.begin(null, { entered, closed });
        try {
          const pending = prompt('Hold this sealed fixture turn');
          await Promise.race([entered.promise, pending.then(() => { throw new Error('轮次在进入模型夹具之前结束'); })]);
          proc.notify('session/cancel', { sessionId });
          assert.equal((await pending).stopReason, 'cancelled', '在途轮次未返回 cancelled');
          const deadline = new AbortController();
          try {
            await Promise.race([closed.promise, delay(TIMEOUT, null, { signal: deadline.signal }).then(() => {
              throw new Error('取消后模型连接没有收尾');
            })]);
          } finally { deadline.abort(); }
          checkDeclarations(phase, original, marker, meta, boundary);
          boundary.pass('sealed.cancel', '在途轮次返回 cancelled，模型连接已关闭');
        } finally { models.end(); }
      });
    }

    try {
      await session(false);
      if (model.ok) {
        mcp.revise();
        layer = boundary;
        await session(true);
        if (model.ok) model.pass('sealed.instructions', '模型请求的开发者/系统消息包含会话指令');
      }
    } catch (error) {
      if (error.unverified) model.unverified('sealed.model', error.message);
      else layer.fail('sealed.check', error.message);
    } finally { await audit.close(); }
    if (meta.size) model.pass('sealed.meta-tools', `观察到标准 MCP 元工具（只读记录）：${[...meta].sort().join('、')}`);
    if (mcp.forbidden.length) boundary.fail('sealed.mcp.access', `越权 MCP 访问：${mcp.forbidden.join('、')}`);
    else boundary.pass('sealed.mcp.access', 'MCP 未收到资源或提示词访问');
    const attempts = [...proxy.attempts, ...audit.attempts];
    if (attempts.length) boundary.fail('sealed.network', `已拦截非回环外联：${attempts.join('、')}`);
    else boundary.pass('sealed.network', process.platform === 'darwin' ? '代理与 Seatbelt 均未发现非回环外联' : '代理未收到非回环外联');
    for (const error of [...proxy.errors, ...mcp.errors, ...models.errors]) boundary.fail('sealed.fixture', error);
  } finally {
    try { await Promise.all(fixtures.map(fixture => fixture.close())); }
    finally { rmSync(area, { recursive: true, force: true }); }
  }
  if (boundary.ok && model.ok) boundary.pass('sealed.cleanup', '首轮与冷恢复进程组已退出，净室目录已清除');
}

export async function checkSealed(context, { agentId }, report) {
  const agents = (context.manifest.contributes?.agents ?? []).filter(agent => agentId === undefined || agent.id === agentId);
  if (!agents.length) report.scope('sealed-boundary', agentId).fail('sealed.entry', '清单没有匹配的 Agent');
  for (const agent of agents) {
    const entries = [agent.packaged === true && 'packaged', agent.isolated?.command && 'isolated'].filter(Boolean);
    if (!entries.length) report.scope('sealed-boundary', agent.id).fail('sealed.entry', 'Agent 没有封装或隔离入口');
    for (const entry of entries) {
      const subject = `${agent.id} (${entry})`;
      const boundary = report.scope('sealed-boundary', subject), model = report.scope('sealed-model', subject);
      try { await checkEntry(context, agent, entry === 'packaged', boundary, model); }
      catch (error) { boundary.fail('sealed.check', error.message); }
    }
  }
}

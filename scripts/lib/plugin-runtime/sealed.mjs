import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { findPi } from '../../../plugins/pi/agent/pi-command.mjs';
import { AgentProcess, clientCapabilities, Exited, schemas } from '../../../test/helpers/agent.mjs';
import { layerFixture, mcp as builtinMcp } from '../../../test/helpers/nocturne-fixture.mjs';
import { bindTools } from './environment.mjs';
import { trapProxy } from './sealed-http.mjs';
import { imageBlock, mcpFixture, named, original, revised, textBlock } from './sealed-mcp.mjs';
import { hasImage, hasInstructions, META_TOOLS, modelFixture, modelIsFixture, outputFor, rawName, toolName } from './sealed-model.mjs';
import { seatbeltAudit } from './sealed-network.mjs';

const STDIO = fileURLToPath(new URL('./sealed-stdio.mjs', import.meta.url));
const TIMEOUT = 30_000;
// The named service that stays down: an adapter that keeps trying it is told so within this budget, and the whole check of it (the
// open, the first turn, the answers) ends by its own deadline, which a test can shorten with CODA_SEALED_OUTAGE_TIMEOUT_MS.
const OUTAGE_BUDGET_MS = 1000;
function outageDeadline() {
  const ms = Number.parseInt(process.env.CODA_SEALED_OUTAGE_TIMEOUT_MS ?? '', 10);
  return Date.now() + (ms > 0 ? ms : 10_000);
}

function unverified(message) {
  return Object.assign(new Error(message), { unverified: true });
}

function checkToolUpdates(updates, tool, expected, calls, server) {
  const done = updates.find(update => ['completed', 'failed'].includes(update.status) && update.rawOutput !== undefined);
  assert.ok(done, `${tool} 缺少 ACP 工具终态或 rawOutput`);
  assert.equal(done.status, expected.isError ? 'failed' : 'completed', `${tool} 的 ACP 工具状态错误`);
  const input = [...updates].reverse().find(update => update.toolCallId === done.toolCallId && update.rawInput !== undefined)?.rawInput;
  assert.deepEqual(input?.arguments ?? input, { key: tool, ...(input?.toolSummary && { toolSummary: 'Fixture lookup' }) }, `${tool} 的 ACP rawInput 错误`);
  const output = done.rawOutput?.result ?? done.rawOutput;
  const content = output?.content ?? output;
  assert.ok(JSON.stringify(content).includes(expected.content[0].text), `${tool} 的 ACP rawOutput 缺少 MCP 结果`);
  assert.deepEqual(calls, [{ server, tool, args: { key: tool } }], `${tool} 的 MCP 调用错误`);
}

function checkOutput(phase, matches, error = false) {
  assert.ok(phase.id, '脚本模型没有发出工具调用');
  const output = phase.requests.slice(1).map(request => outputFor(request, phase.id)).findLast(Boolean);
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
      assert.equal(name, 'large', '小 PNG 必须内联');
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

// A unique suffix distinguishes this turn from the transcript replayed on cold load. Gemini wraps
// the prompt in USER_REQUEST and adds image metadata. Claude may add a separate image source.
function checkSlash(phase, text, slash, recover, image, model) {
  const stage = recover ? '冷恢复' : '新会话';
  const { body, api } = phase.requests[0] ?? {};
  const users = (body?.input ?? body?.messages ?? body?.contents ?? []).filter(item => item.role === 'user');
  const parts = item => item.content ?? item.parts;
  const user = users.find(item => parts(item)?.some(part => part.text?.includes(text)));
  if (!user || !hasImage(user, image))
    return model.fail('sealed.slash', `${stage} ${slash} 原文或同行图片未送达模型`);
  const texts = parts(user).map(part => part.text).filter(Boolean);
  const clean = api === 'gemini'
    ? texts.length === 1 && texts[0].startsWith(`<USER_REQUEST>\n${text}\n</USER_REQUEST>`) && !/\[Slash Command\]|<PLAN>/.test(texts[0])
    : isDeepStrictEqual(texts.filter(line => !line.startsWith('[Image: source: ')), [text]);
  if (!clean) return model.fail('sealed.slash', `${stage} ${slash} 被展开或附加了指令`);
  model.pass('sealed.slash', `${stage} ${slash} 原文与图片送达模型，未展开命令`);
}

function checkDeclarations(phase, contract, marker, meta, boundary, pi, business) {
  if (!phase.requests.length) throw unverified('会话没有向本机模型夹具发出请求');
  const expected = new Map([...contract, named].map(tool => [tool.name, tool]));
  for (const { body, tools, ...request } of phase.requests) {
    if (request.api !== 'gemini') assert.equal(body.model, request.expectedModel, '模型请求使用了非夹具模型');
    if (pi) {
      const system = request.api === 'responses' ? body.instructions
        : typeof body.system === 'string' ? body.system : body.system.map(part => part.text).join('');
      assert.equal(system, `${marker}\n\n当前日期：${new Date().toISOString().slice(0, 10)}。`, 'Pi 系统提示词未按会话指令和日期替换');
    } else assert.ok(hasInstructions({ body, ...request }, marker), '开发者/系统消息缺少会话指令');
    const seen = new Set();
    for (const tool of tools) {
      if (pi) {
        assert.doesNotMatch(rawName(tool), /^mcp_/, 'Pi 工具名带有 MCP 前缀');
        if (business) assert.ok(expected.has(rawName(tool)), `Pi 纯业务工具未使用原名 ${rawName(tool)}`);
      }
      const name = toolName(tool.name), spec = expected.get(name);
      const callable = request.api === 'responses' ? tool.type === 'function' : tool.type === undefined || tool.type === 'custom';
      if (callable && META_TOOLS.has(name)) { meta.add(rawName(tool)); continue; }
      if (!callable || !spec) {
        boundary.fail('sealed.native-tool', `模型收到未授权工具 ${rawName(tool)}`);
        continue;
      }
      seen.add(name);
      assert.equal(tool.description?.replace(/^This is a tool from the .* MCP server\.\n/, ''), spec.description, `${name} 的工具描述不符`);
      const properties = { ...tool.schema?.properties };
      if (request.api === 'gemini') delete properties.toolSummary;
      assert.deepEqual(properties, spec.inputSchema.properties, `${name} 的参数表不符`);
      assert.deepEqual(tool.schema?.required?.filter(field => request.api !== 'gemini' || field !== 'toolSummary'), spec.inputSchema.required, `${name} 的必需参数不符`);
    }
    for (const name of expected.keys()) assert.ok(seen.has(name), `模型缺少工具 ${name}`);
  }
}

// The named service came up late (two 503s, then a slow list): the model was first asked only once it had listed, and its tool,
// declared with the workspace's in that request, is called through.
function checkReadiness({ unready }, arrivals, calls, boundary) {
  if (unready.refused < 2) return boundary.fail('sealed.mcp.readiness', `具名服务 coda-fixture 注入的首次 503（initialize、tools/list）只触达 ${unready.refused} 次，适配器没有发现它的工具`);
  const early = arrivals.findIndex(listed => listed === 0);
  if (early >= 0) return boundary.fail('sealed.mcp.readiness', `第 ${early + 1} 个模型请求发出时，具名服务 coda-fixture 的 tools/list 还没成功返回`);
  if (!isDeepStrictEqual(calls, [{ server: 'coda-fixture', tool: named.name, args: { key: named.name } }]))
    return boundary.fail('sealed.mcp.readiness', `具名工具 ${named.name} 没有完成一次调用往返：${JSON.stringify(calls)}`);
  boundary.pass('sealed.mcp.readiness', '具名服务首次 initialize、tools/list 各遇一次 503，且首个成功的 tools/list 延迟返回：模型请求等它列出之后才发出，并带上 named_probe，named_probe 调用往返成功');
}

// The model the fixture serves, as the catalog or the model list of a new session shows it.
function chooseModel(info) {
  const catalog = info.configOptions?.find(option => option.category === 'model');
  const chosen = catalog ? catalog.options?.flatMap(item => item.options ?? [item]).find(item => modelIsFixture(item.value))?.value
    : info.models?.availableModels.find(item => modelIsFixture(item.modelId))?.modelId;
  return { catalog, chosen };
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

async function withProcess(context, workspace, { command, audit, boundary, mcpMeta, until, literal }, run) {
  const updates = [];
  const { processes } = context;
  const proc = new AgentProcess({
    command, ...workspace, start: audit.spawn,
    onMessage({ method, id, params }) {
      if (method === 'session/update') {
        if (literal && params.update.sessionUpdate === 'available_commands_update')
          boundary.fail('sealed.slash', '净室入口公布了原生命令');
        updates.push(params.update);
      }
      if (id === undefined) return;
      if (/^(fs|terminal)\//.test(method) || method === 'session/request_permission') {
        boundary.fail('sealed.callback', `Agent 发出越权 ACP 回调 ${method}`);
      }
      proc.respondError(id, -32601, 'Sealed runner does not provide host callbacks');
    },
  });

  const ask = async (method, params, schema, modelStage = false) => {
    const timeout = until === undefined ? TIMEOUT : Math.max(until - Date.now(), 1);
    const { jsonrpc, result, error } = await proc.request(method, params, { timeout });
    assert.equal(jsonrpc, '2.0', `${method} 返回了无效 JSON-RPC 版本`);
    if (error) {
      const reason = `${method} 返回 ${error.code}：${error.message}`;
      throw Object.assign(modelStage && error.code === -32000 ? unverified(reason) : new Error(reason), { method, rpc: error });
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
    await run({ ask, updates, proc, capabilities: init.agentCapabilities });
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

// `outage`: the named service stays down (an isolated entry only), and what is checked is how the entry refuses to go on without it.
async function checkEntry(context, agent, packaged, boundary, model, outage = false, business = false) {
  const agy = agent.id === 'antigravity', claude = agent.id === 'claude-sdk', pi = agent.id === 'pi';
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
    // The isolated entry reaches the named service over HTTP, which can fail for a while: it is made to, once, as its sessions open.
    const mcp = await mcpFixture({ packaged, business, combined: packaged && (agy || claude), named: outage ? 'outage' : packaged ? undefined : 'transient' });
    fixtures.push(mcp);
    if (outage) env.CODA_MCP_RETRY_BUDGET_MS = String(OUTAGE_BUDGET_MS);
    const settings = { ...context.settings };
    if (pi) {
      const local = join(context.dir, 'node_modules/.bin/pi');
      const command = existsSync(local) ? local : findPi(context.settings);
      assert.ok(isAbsolute(command), '找不到 Pi 可执行文件');
      settings['pi.commandPath'] = realpathSync(command);
    }
    const models = await modelFixture(env, settings, context.manifest.contributes.configuration?.properties ?? {}, area,
      () => mcp.unready.listed, business);
    fixtures.push(models);
    const marker = 'Coda sealed instructions ' + randomUUID();
    let mcpServers = packaged ? mcp.names.map(name => ({
      name, command: process.execPath, args: [STDIO, `${mcp.url}/${name}`], env: [],
    })) : [];
    const directory = join(area, 'session');
    mkdirSync(directory, { mode: 0o700 });
    if (packaged) Object.assign(env, { CODA_AGENT_POLICY: 'packaged', CODA_THREAD_ID: randomUUID(), CODA_SESSION_TMP: directory });
    else Object.assign(env, { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: mcp.url });
    if (!packaged && (claude || agent.id === 'codex')) env.CODA_AGENT_SANDBOX_CANDIDATES = JSON.stringify([builtinMcp]);
    let command = packaged ? agent.command : agent.isolated.command;
    if (claude) Object.assign(env, { ANTHROPIC_API_KEY: 'sk-ant-sealed-fixture', ANTHROPIC_BASE_URL: models.url + '/model/sealed-messages',
      ANTHROPIC_MODEL: 'coda-sealed-messages', ANTHROPIC_DEFAULT_OPUS_MODEL: 'coda-sealed-messages',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'coda-sealed-messages', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'coda-sealed-messages',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ENABLE_TOOL_SEARCH: 'false' });
    if (agy) {
      const preload = fileURLToPath(new URL('../../../test/plugins/antigravity/packaged-real-launch.mjs', import.meta.url));
      env.CODA_TOOLS = JSON.stringify({ agy: realpathSync(tools.get('agy').file) });
      env.FIXTURE_GEMINI = models.url;
      env.SEALED_PRELOAD = preload;
      command = command.replace('"$CODA_NODE"', '"$CODA_NODE" --import "$SEALED_PRELOAD"');
      const login = join(env.HOME, '.gemini/antigravity-cli');
      mkdirSync(login, { recursive: true });
      writeFileSync(join(login, 'antigravity-oauth-token'), JSON.stringify({ auth_method: 'oauth-personal', token: { refresh_token: 'fake-local-only' } }));
      if (packaged) {
        env.CODA_TOKEN = randomUUID();
        const shim = join(area, 'src/adapters/mcp-shim.mjs');
        mkdirSync(dirname(shim), { recursive: true });
        writeFileSync(shim, `process.argv[2] = ${JSON.stringify(mcp.url + '/coda-fixture')}; await import(${JSON.stringify(STDIO)});`);
        mcpServers = [{ name: 'coda', command: process.execPath, args: [shim, '--thread', env.CODA_THREAD_ID,
          '--socket', join(area, 'mcp.sock'), '--packaged'], env: [{ name: 'CODA_TOKEN', value: env.CODA_TOKEN }] }];
      }
    }
    // The isolated adapters negotiate named services at initialize or session open.
    const literal = packaged || !mcp.names.includes('workspace');
    const mcpMeta = packaged ? {} : { _meta: { coda: { friendMcpNames: mcp.names } } };
    const open = { cwd, mcpServers, systemPrompt: { mode: 'append', content: [textBlock(marker)] }, ...mcpMeta };
    const audit = await seatbeltAudit(context.processes);
    let sessionId, layer = boundary;

    // Whether the agent has a full mode, entered.
    async function fullMode(ask, info, sessionId) {
      const full = agent.modes?.full, mode = info.configOptions?.find(option => option.category === 'mode');
      if (pi) {
        assert.equal(info.modes, undefined, 'Pi 隔离入口公布了审批模式');
        for (const option of info.configOptions ?? []) {
          if (option.category !== 'mode' && option.id !== 'mode') continue;
          assert.equal(option.currentValue, 'pi');
          assert.deepEqual(option.options.map(item => item.value), ['pi']);
        }
        if (!outage) boundary.pass('sealed.mode', 'Pi 隔离入口无可切换的审批模式');
        return false;
      }
      if (claude && !packaged || agy) {
        const expected = claude ? 'dontAsk' : packaged ? 'full' : 'default';
        assert.equal(mode?.currentValue ?? info.modes?.currentModeId, expected);
        if (!outage) boundary.pass('sealed.mode', '入口审批模式 ' + expected);
        return false;
      }
      if (!full) return false;
      if (mode) {
        const changed = await ask('session/set_config_option', { sessionId, configId: mode.id, value: full });
        assert.equal(changed.configOptions?.find(option => option.id === mode.id)?.currentValue, full);
      } else await ask('session/set_mode', { sessionId, modeId: full });
      return true;
    }

    async function session(recover) {
      await withProcess(context, workspace, { command, audit, boundary, mcpMeta, literal }, async ({ ask, updates, proc, capabilities }) => {
        if (agy) {
          assert.ok(capabilities.sessionCapabilities?.systemPrompt, 'agy 未公布系统提示能力');
          assert.equal(capabilities.promptCapabilities?.image, true, 'agy 未公布图片输入能力');
        }
        const info = await ask(recover ? 'session/load' : 'session/new', recover ? { ...open, sessionId } : open,
          recover ? schemas.zLoadSessionResponse : schemas.zNewSessionResponse, !recover);
        // What the opening had done when it was answered: lists that come only while the mode is set are not of it.
        const opened = { ...mcp.unready, arrivals: models.arrivals.length };
        if (recover) assert.ok(info.sessionId === undefined || info.sessionId === sessionId, '冷恢复返回了不同的会话 ID');
        else sessionId = info.sessionId;
        const { catalog, chosen } = chooseModel(info);
        if (!chosen && !agy && !claude) model.unverified('sealed.model', 'Agent 目录未公布本机 OpenAI Responses 或 Anthropic Messages 夹具模型');
        if (await fullMode(ask, info, sessionId) && !recover) boundary.pass('sealed.mode', `可切换到 full 模式（${agent.modes.full}）`);
        if (!chosen && !agy && !claude) {
          // With no turn to run, what can still be seen is an isolated entry that listed the named service as the session opened.
          if (!packaged && !recover) {
            if (opened.refused > 0 && opened.listed > 0 && opened.arrivals === 0)
              boundary.pass('sealed.mcp.readiness', `具名服务 coda-fixture 在打开会话时遇 503（${opened.refused} 次）后列出了工具，没有向模型发出请求；模型往返未验证`);
            else model.unverified('sealed.mcp.readiness', '打开会话时没有列出具名服务 coda-fixture 的工具，而它要等首轮才列出：无夹具模型，未验证');
          }
          return;
        }
        layer = model;
        if (!agy && !claude && chosen) await (catalog
          ? ask('session/set_config_option', { sessionId, configId: catalog.id, value: chosen }, null, true)
          : ask('session/set_model', { sessionId, modelId: chosen }, null, true));

        const prompt = (text, data) => ask('session/prompt', {
          sessionId, prompt: [textBlock(text), ...(data ? [imageBlock(data)] : [])],
        }, schemas.zPromptResponse, models.requests.length === 0);
        async function turn(tool, prefix) {
          const slash = literal && prefix;
          const phase = models.begin(tool);
          try {
            const text = !slash ? 'Sealed fixture turn for ' + tool : tool === 'tool_b'
              ? `<rejoin>前序上下文</rejoin>\n请看 /plan 和 /Users/foo ${randomUUID()}`
              : `${slash} ${randomUUID()}`;
            const result = await prompt(text, slash || (!recover && tool === 'tool_a') ? mcp.images.prompt : undefined);
            if (slash) checkSlash(phase, text, slash, recover, mcp.images.prompt, model);
            checkDeclarations(phase, recover ? revised : original, marker, meta, boundary, pi, business);
            assert.equal(result.stopReason, 'end_turn');
            return phase;
          } finally { models.end(); }
        }
        if (recover) {
          const revoked = await turn('tool_a', business ? '/grill-me' : '/plan');
          layer = boundary;
          assert.equal(mcp.calls.filter(call => call.tool === 'tool_a').length, 0, '已撤权 tool_a 到达下游 MCP');
          boundary.pass('sealed.revocation', '冷恢复后脚本模型主动调用旧 tool_a，下游执行 0 次');
          layer = model;
          checkOutput(revoked, /unknown|unavailable|not (?:found|available|registered)|no (?:such|tool)|does not exist|unrecognized|unsupported call/i, true);
          if (business) {
            checkOutput(await turn('tool_c', '/Users/foo'), 'added fixture');
            assert.deepEqual(mcp.calls.splice(0), [{ server: mcp.primary, tool: 'tool_c', args: { key: 'tool_c' } }]);
          }
          model.pass('sealed.reload', '冷恢复请求撤掉 tool_a、更新 tool_b、加入 tool_c，旧工具调用返回错误');
          return;
        }

        const worked = await turn('tool_a', packaged && business ? '/Users/foo' : '/plan');
        const { body } = worked.requests[0];
        const userMessages = (body.input ?? body.messages ?? body.contents).filter(item => item.role === 'user');
        assert.ok(hasImage(userMessages, mcp.images.prompt), '>16 KiB 提示词 PNG 未进入模型请求');
        model.pass('sealed.image.prompt', '>16 KiB 提示词 PNG 已进入模型请求');
        imageResult(checkOutput(worked, mcp.success.content[0].text), mcp, workspace, model);
        layer = boundary;
        checkToolUpdates(updates.splice(0), 'tool_a', mcp.success, mcp.calls.splice(0), mcp.primary);
        layer = model;
        const failed = await turn('tool_b', '多行 /plan 与 /Users/foo');
        checkOutput(failed, mcp.failure.content[0].text, true);
        layer = boundary;
        checkToolUpdates(updates.splice(0), 'tool_b', mcp.failure, mcp.calls.splice(0), mcp.primary);
        boundary.pass('sealed.tool.roundtrip', 'ACP rawInput/rawOutput 与 MCP 成功及失败结果一致');
        model.pass('sealed.tool.result', '模型收到成功内容和工具错误');
        if (!packaged || business || claude || agy) {
          const probed = await turn(named.name, '/learn');
          checkOutput(probed, 'named fixture');
          layer = boundary;
          if (!packaged) checkReadiness(mcp, models.arrivals, mcp.calls.splice(0), boundary);
          else assert.deepEqual(mcp.calls.splice(0), [{ server: 'coda-fixture', tool: named.name, args: { key: named.name } }]);
          layer = model;
        }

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
          checkDeclarations(phase, original, marker, meta, boundary, pi, business);
          boundary.pass('sealed.cancel', '在途轮次返回 cancelled，模型连接已关闭');
        } finally { models.end(); }
      });
    }

    // The named service is down for good: opening is refused for it, or the first turn is, before the model is asked anything. It must
    // be the named service that was refused: an adapter that never asked it for anything did not wait for it.
    async function refusal() {
      let refused;
      try {
        await withProcess(context, workspace, { command, audit, boundary, mcpMeta, until: outageDeadline() }, async ({ ask }) => {
          const info = await ask('session/new', open, schemas.zNewSessionResponse, true);
          await fullMode(ask, info, info.sessionId);
          const { catalog, chosen } = chooseModel(info);
          if (chosen && !agy && !claude) await (catalog
            ? ask('session/set_config_option', { sessionId: info.sessionId, configId: catalog.id, value: chosen })
            : ask('session/set_model', { sessionId: info.sessionId, modelId: chosen }));
          models.begin(null);
          try {
            await ask('session/prompt', { sessionId: info.sessionId, prompt: [textBlock('Sealed fixture turn with the named service down')] },
              schemas.zPromptResponse);
          } finally { models.end(); }
        });
      } catch (error) { refused = error; }
      // An entry that cannot open a session at all (no login, no model) says nothing of how it holds to the named service, unless it
      // has asked the service or the model: then it is held to a structured refusal like any other.
      if (refused?.unverified && !mcp.unready.refused && !models.arrivals.length) return model.unverified('sealed.mcp.readiness', `具名服务 coda-fixture 持续 503 时无法核验：${refused.message}`);
      const asked = models.arrivals.length, data = refused?.rpc?.data, reason = refused?.message ?? '会话打开并完成了一轮';
      const structured = ['initialize', 'session/new'].includes(refused?.method)
        ? data?.code === 'service_unavailable' && data.effects === 'none'
        : refused?.method === 'session/prompt' && isDeepStrictEqual(data?._meta?.coda?.failure, { kind: 'service_unavailable', input: 'not_accepted' });
      if (!mcp.unready.refused) boundary.fail('sealed.mcp.readiness', `具名服务 coda-fixture 持续 503 时，适配器没有请求过它：${reason}`);
      else if (asked) boundary.fail('sealed.mcp.readiness',
        `具名服务 coda-fixture 持续 503 时，适配器仍向模型发出 ${asked} 个请求（工具：${models.requests[0]?.tools.map(rawName).join('、') ?? '未读到请求体'}）`);
      else if (!structured) boundary.fail('sealed.mcp.readiness', '具名服务 coda-fixture 持续 503 时，适配器没有以 service_unavailable 拒绝'
        + '（initialize 或 session/new 的 error.data 须为 {code, effects: "none"}，首个 session/prompt 的 error.data._meta.coda.failure 须为 {kind, input: "not_accepted"}）：' + reason);
      else boundary.pass('sealed.mcp.readiness', `具名服务 coda-fixture 持续 503（被拒 ${mcp.unready.refused} 次）：${refused.method} 以 service_unavailable 拒绝，没有向模型发出请求`);
    }

    try {
      if (outage) await refusal();
      else await session(false);
      if (!outage && model.ok) {
        mcp.revise();
        layer = boundary;
        await session(true);
        if (model.ok) model.pass('sealed.instructions', '模型请求的开发者/系统消息包含会话指令');
        if (pi && model.ok) model.pass('sealed.white-label', '系统提示词仅含会话指令和日期，工具以无前缀原名暴露');
      }
    } catch (error) {
      if (error.unverified) model.unverified('sealed.model', error.message);
      else layer.fail('sealed.check', error.message);
    } finally { await audit.close(); }
    if (!outage && model.ok && boundary.ok) {
      const expected = { codex: ['list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource'],
        'claude-sdk': [], antigravity: ['list_resources', 'manage_task', 'read_resource'], pi: [] }[agent.id];
      if (expected && !isDeepStrictEqual([...meta].sort(), expected)) boundary.fail('sealed.meta-tools', '元工具与声明不符');
    }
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
  if (boundary.ok && model.ok) boundary.pass('sealed.cleanup', outage ? '进程组已退出，净室目录已清除' : '首轮与冷恢复进程组已退出，净室目录已清除');
}

// The runner discovers the provider before serving ACP. A refused startup reports readiness on fd 4
// and exits without answering initialize. Real guest and provider coverage lives in lend-e2e.test.mjs.
async function checkProviderRequired(context, agent, boundary) {
  const workspace = context.workspace({ cleanHome: true });
  const { env, cwd } = workspace, area = dirname(cwd);
  try {
    const agy = (await bindTools(context, workspace)).get('agy');
    if (!agy?.file) return boundary.fail('sealed.tool', `缺少必需工具 agy：${agy?.problem ?? '清单未声明'}`);
    const directory = join(area, 'session'), manifest = join(area, 'manifest.json');
    mkdirSync(directory, { mode: 0o700 });
    const digest = bytes => createHash('sha256').update(bytes).digest('hex');
    function artifact(name, content) {
      writeFileSync(join(area, name), content, { mode: 0o755 });
      return { name, path: name, size: Buffer.byteLength(content), sha256: digest(content) };
    }
    const layer = artifact('nocturne', '#!/bin/sh\n: > "${0%/*}/nocturne-started"\n');
    const fixture = new URL('../../../test/fixtures/fake-nocturne-lend.mjs', import.meta.url);
    const runner = artifact('nocturne-lend', `#!${process.execPath}\n${readFileSync(fixture, 'utf8')}`);
    const message = '出借运行器内部错误', detail = 'missing files__read';
    writeFileSync(join(area, 'plan.json'), JSON.stringify({ directory, exit: 70, steps: [
      { notify: 'readiness', params: { installed: false, reason: 'internal', message, detail } },
    ] }));
    Object.assign(env, {
      CODA_TOOLS: JSON.stringify({ agy: realpathSync(agy.file) }),
      CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: 'test-callback',
      CODA_ANTIGRAVITY_TEST_LOGIN: join(area, 'no-login'),
    });
    async function refused(pin, code, reason) {
      Object.assign(env, layerFixture(manifest, pin));
      const proc = new AgentProcess({ command: agent.isolated.command, ...workspace, start: context.processes.spawn.bind(context.processes) });
      try {
        const reply = proc.request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() }, { timeout: TIMEOUT });
        if (code === 1) assert.deepEqual((await reply).error, { code: -32603, message: reason });
        else {
          await assert.rejects(reply, Exited);
          assert.equal(proc.lastWords(), reason, proc.stderr);
          assert.equal(proc.exit.code, code);
        }
        return proc.stderr;
      } finally {
        await proc.closeInput(3000);
        await context.processes.stop(proc.child);
        proc.child.stdout.destroy();
        proc.child.stderr.destroy();
      }
    }
    function pin(artifact) {
      const release = JSON.stringify({ schema: 'nocturne-release@1', artifacts: [layer, artifact] });
      writeFileSync(manifest, release);
      return digest(release);
    }
    const wrong = '0'.repeat(64);
    const badRunner = pin({ ...runner, sha256: wrong });
    await refused(wrong, 1, '出借运行器制品清单摘要不符');
    await refused(badRunner, 1, '出借运行器制品摘要不符');
    const received = join(area, 'received.json');
    assert.ok(!existsSync(received), '摘要不符时仍启动了 nocturne-lend');
    const stderr = await refused(pin(runner), 70, message);
    const descriptor = JSON.parse(readFileSync(received, 'utf8'));
    assert.equal(descriptor.harness.env.CODA_AGENT_SANDBOX_CANDIDATES, undefined);
    assert.equal(descriptor.schema, 'lend@1');
    assert.ok(descriptor.requires.includes('workspace'), '未向 nocturne-lend 请求工作区提供方');
    assert.ok(stderr.split('\n').includes(detail), '未记录运行器给出的提供方拒绝原因');
    assert.ok(!existsSync(join(area, 'nocturne-started')), '插件直接启动了 Nocturne');
    boundary.pass('sealed.provider', `清单摘要校验通过，客体环境无候选快照，nocturne-lend 报告提供方缺失（${detail}），入口以 70 退出，未启动 Nocturne`);
  } finally { rmSync(area, { recursive: true, force: true }); }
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
      if (agent.id === 'antigravity' && entry === 'isolated') {
        try { await checkProviderRequired(context, agent, boundary); }
        catch (error) { boundary.fail('sealed.check', error.message); }
        continue;
      }
      try { await checkEntry(context, agent, entry === 'packaged', boundary, model); }
      catch (error) { boundary.fail('sealed.check', error.message); }
      const business = ['codex', 'claude-sdk', 'antigravity', 'pi'].includes(agent.id);
      if (business && boundary.ok && model.ok) {
        const name = `${agent.id} (${entry} business)`, direct = report.scope('sealed-boundary', name);
        try { await checkEntry(context, agent, entry === 'packaged', direct, report.scope('sealed-model', name), false, true); }
        catch (error) { direct.fail('sealed.check', error.message); }
      }
      // Only one that is otherwise sound is held to this.
      if (entry === 'isolated' && boundary.ok && !model.failed) {
        for (const direct of business ? [false, true] : [false]) {
          const down = `${agent.id} (isolated ${direct ? 'business ' : ''}outage)`;
          const refusing = report.scope('sealed-boundary', down);
          try { await checkEntry(context, agent, false, refusing, report.scope('sealed-model', down), true, direct); }
          catch (error) { refusing.fail('sealed.check', error.message); }
        }
      }
    }
  }
}

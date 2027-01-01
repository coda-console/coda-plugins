// canon 流程测试共用：照流程定义（BPMN）逐个节点走，脚本真跑、git 用真仓库，只有 coda、gh 与核验会话是替身。
// 表达式用与引擎同版本的 FEEL（../composer/feel.mjs）求值；人工任务与宿主动作由用例回答。
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { evaluate } from 'feelin';
import { typedContext, typedValue } from '../composer/feel.mjs';

export const PLUGIN = fileURLToPath(new URL('../../../plugins/canon', import.meta.url));
export const RUN = '11111111-1111-4111-8111-111111111111', DELIVERY = '22222222-2222-4222-8222-222222222222';
export const sha = seed => seed.repeat(40).slice(0, 40);
export const digest = seed => `sha256:${seed.repeat(64).slice(0, 64)}`;
export const owner = { responder: { kind: 'user' } }, agent = { responder: { kind: 'agent' } };
export const later = (days = 1) => new Date(Date.now() + days * 86_400_000).toISOString();

const TOOL = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2), file = process.env.WORLD, world = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(world));
const say = value => console.log(typeof value === 'string' ? value : JSON.stringify(value));
const no = text => { console.error(text); process.exit(1); };
appendFileSync(process.env.CALLS, JSON.stringify({ tool: TOOL_NAME, args, thread: Boolean(process.env.CODA_THREAD_ID) }) + '\\n');
`;
const TOOLS = {
  coda: `
if (args[0] === 'resources') { say('title  核验者甲'); process.exit(0); }
if (args[0] === 'query' && args.slice(1).join(' ') === 'coda/thread@1 thread-1 workspace' && world.workspace) { say(world.workspace); process.exit(0); }
if (args[0] !== 'self') no('替身没有这个命令');
const input = JSON.parse(args[2]);
// 真跑只读桥（main.mjs）：会话、输入框与运行的记录、需求原文都由用例写在这个世界里。运行记录可以只写 found 那一层的字段，这里补齐成宿主的样子。
const record = found => found && { ...found, spec: { project: found.project, plugin: found.plugin ?? undefined, workflow: found.workflow, ...found.spec }, status: { state: found.state, ...found.status } };
const bridge = () => import(process.env.CODA_PLUGIN_PATH + '/main.mjs').then(async ({ activate }) => {
  const handlers = {}, nothing = { dispose() {} };
  await activate({ self: { handle: (name, handler) => { handlers[name] = handler; return nothing; } }, protocols: { register: () => nothing }, watch: async () => nothing, tell: async () => {},
    get: async ({ kind, id }) => (kind === 'coda/workflow-run@2' ? record(world.runs[id]) : (kind === 'coda/thread@1' ? world.threads : world.composers)?.[id]) ?? null,
    query: async ({ id }) => { if (!Object.hasOwn(world.requirements, id)) throw new Error('读不到'); return { message: world.requirements[id] }; } });
  say(await handlers[args[1]](input));
}).catch(error => no(error.message));
if (args[1] === 'run') say(world.runs[input.run] ?? { found: false });
else if (args[1] === 'owner-context') bridge();
else if (args[1] === 'prior-develop') { if (world.priorFails) no('断网'); else bridge(); }
else if (args[1] === 'pull-request-runs') say({ runs: world.followers[input.url] ?? [] });
else if (args[1] === 'node-history') say({ instances: world.history[input.node] ?? [] });
else no('未知：' + args[1]);`,
  'coda-agent': `
const prompt = readFileSync(args[args.indexOf('--prompt-file') + 1], 'utf8');
world.prompts.push({ prompt, args });
const answer = world.answers.shift();
save();
if (answer === undefined) no('没有准备核验答复');
say({ session: 'verify-session', answer });`,
  gh: `
const tip = branch => execFileSync('git', ['-C', process.env.ORIGIN, 'rev-parse', 'refs/heads/' + branch], { encoding: 'utf8' }).trim();
// 与 GitHub 一样：baseRef 是目标分支此刻的提交（没有真仓库的用例写在 baseTip），baseRefOid 停在旧提交上。
const live = found => { const pr = { ...found, baseRef: { target: { oid: found.baseTip ?? tip(found.baseRefName) } } }; delete pr.baseTip; return pr.branch && pr.state === 'OPEN' ? { ...pr, headRefOid: tip(pr.branch) } : pr; };
const value = name => args[args.indexOf(name) + 1];
if (args[0] === 'api' && args[1] !== 'graphql') {
  const path = args.find(a => a.startsWith('repos/'));
  if (!Object.hasOwn(world.api, path)) no('gh: Not Found (HTTP 404)');
  say(world.api[path]);
} else if (args[0] === 'pr' && args[1] === 'view') { const pr = world.prs[args[2]] ? live(world.prs[args[2]]) : no('没有这个 PR'); say({ headRefOid: pr.headRefOid, baseRefName: pr.baseRefName }); }
else if (args[0] === 'api') {
  const [owner, name, number] = ['owner', 'name', 'number'].map(key => args.find(a => a.startsWith(key + '=')).slice(key.length + 1));
  const pr = world.prs['https://' + value('--hostname') + '/' + owner + '/' + name + '/pull/' + number];
  if (!pr) no('没有这个 PR');
  say(live(pr));
} else if (args[1] === 'list') say(Object.values(world.prs).filter(pr => pr.state === value('--state').toUpperCase() && pr.branch === value('--head')).map(pr => ({ url: pr.url, headRefOid: pr.headRefOid, headRefName: pr.branch, baseRefName: pr.baseRefName, isCrossRepository: false })));
else if (args[1] === 'create') {
  const number = Object.keys(world.prs).length + 1, url = 'https://github.com/acme/app/pull/' + number;
  world.prs[url] = { url, number, state: 'OPEN', branch: value('--head'), title: value('--title'), body: readFileSync(value('--body-file'), 'utf8'), baseRefName: value('--base'), baseRefOid: 'b'.repeat(40), mergeCommit: null, mergeable: 'MERGEABLE' };
  save(); say(url);
} else if (args[1] === 'edit') { world.prs[args[2]].body = readFileSync(value('--body-file'), 'utf8'); save(); }
else if (args[1] === 'checks') { let checks = world.checks[args[2]] ?? [{ name: 'test', bucket: 'pass', state: 'SUCCESS' }]; if (Array.isArray(checks[0])) { const queue = checks; checks = queue[0]; if (queue.length > 1) { queue.shift(); save(); } } say(checks); process.exit(checks.some(c => c.bucket === 'fail') ? 1 : 0); }
else if (args[1] === 'merge') {
  const url = /^http/.test(args[2]) ? args[2] : 'https://' + value('--repo') + '/pull/' + args[2], pr = live(world.prs[url]);
  if (world.merge === 'fail') no('merge failed');
  if (pr.headRefOid !== value('--match-head-commit')) no('head changed');
  Object.assign(world.prs[url], world.merge === 'queue' ? { mergeQueueEntry: { id: 'q' } } : { state: 'MERGED', headRefOid: pr.headRefOid, mergeCommit: { oid: (pr.number + 'e').repeat(40).slice(0, 40) } });
  save();
} else no('替身没有这个命令：' + args.join(' '));`,
};

export function world(t, over = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'canon-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = name => join(root, name);
  for (const name of ['bin', 'artifacts', 'tmp']) mkdirSync(at(name));
  for (const [name, body] of Object.entries(TOOLS)) { writeFileSync(at(`bin/${name}`), TOOL.replace('TOOL_NAME', JSON.stringify(name)) + body); chmodSync(at(`bin/${name}`), 0o755); }
  writeFileSync(at('calls'), '');
  const read = () => JSON.parse(readFileSync(at('world.json'), 'utf8'));
  const change = edit => { const now = read(); edit(now); writeFileSync(at('world.json'), JSON.stringify(now)); };
  writeFileSync(at('world.json'), JSON.stringify({ runs: {}, followers: {}, history: {}, prs: {}, checks: {}, api: {}, threads: { root: { spec: {} }, 'thread-1': { spec: { parent: { id: 'root' } } } }, composers: {}, requirements: {}, answers: [], prompts: [], merge: '', ...over }));
  // 测试可能就跑在 Coda 的流程步骤里：不沿用外面的开工来历、设置与会话。
  const env = { ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, WORLD: at('world.json'), CALLS: at('calls'), ORIGIN: at('origin.git'), CODA_ARTIFACTS: at('artifacts'), RUNNER_TEMP: at('tmp'), CODA_PLUGIN_PATH: PLUGIN,
    GITHUB_OUTPUT: at('outputs'), GITHUB_STEP_SUMMARY: at('summary'), GITHUB_RUN_ID: RUN, CODA_THREAD_ID: 'thread-1', CODA_PLUGIN_SETTINGS: '{}', CODA_RUN_START: 'user', RETRY_SECONDS: '0.01', EVERY: '0.01',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GH_REPO: undefined,
    // 登录脚本会改 PATH，绕过替身；真的 gh 也不给它任何登录信息。
    BASH_ENV: undefined, ENV: undefined, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_CONFIG_DIR: at('gh-config') };
  // 脚本步骤打进日志的文字，按走到的先后。
  const logs = [];
  const calls = () => readFileSync(at('calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const artifact = name => JSON.parse(readFileSync(at(`artifacts/${name}.json`), 'utf8'));
  return { root, at, env, read, change, calls, artifact, logs };
}
// 真仓库：origin 是裸仓库，repo 是托管克隆，默认分支 main 上一个提交。
export function repository(w) {
  const git = (...args) => execFileSync('git', args, { cwd: existsSync(w.at('repo')) ? w.at('repo') : w.root, env: w.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet', '--bare', '-b', 'main', w.at('origin.git'));
  git('init', '--quiet', '-b', 'main', w.at('repo'));
  git('remote', 'add', 'origin', w.at('origin.git'));
  const commit = (text, branch) => {
    if (branch) git('checkout', '--quiet', branch);
    writeFileSync(join(w.at('repo'), 'app.txt'), `${text}\n`);
    git('add', '.'); git('commit', '--quiet', '-m', text);
    const head = git('rev-parse', 'HEAD');
    if (branch) git('checkout', '--quiet', 'main');
    return head;
  };
  const first = commit('开始');
  git('push', '--quiet', 'origin', 'main');
  return { git, commit, first };
}

// 一条检查子运行：把它的记录写进世界，返回 run-workflows 批次里的那一项（没有提交号，提交号只在记录里）。
export function child(w, { id, workflow = id, plugin = null, commit, inputs = {}, state = 'succeeded', outputs = {} }) {
  w.change(now => { now.runs[id] = { found: true, id, local: true, project: 'p-app', plugin, workflow, state, spec: { commit, inputs }, status: { state, outputs } }; });
  return { workflow, runId: id, state, outputs };
}
const text = value => value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
// 走一条流程，直到结束事件。answers[任务] 是答复或 (任务) => 答复，一个任务出几次就给几项的数组；actions[动作或节点] 是 (参数) => 输出，抛错就走错误边界。
// replay 里的脚本步骤走到时跑两遍、丢掉第一遍的输出，列几次就对前几次有效：状态已落盘、输出还没记下就中断，恢复后重跑这一步。gh pr checks 的替身给的是列表的列表时，每读一次用掉一项，最后一项留着。
// before[步骤] 在走到这个步骤、还没跑它的时候调用：这时外面变了什么。
// unwritable 里的脚本步骤第一次正式跑时写不了 GITHUB_OUTPUT（磁盘满、目录没了），这一步因此失败。
export async function walk(w, name, { inputs = {}, message = '', vars = {}, answers = {}, actions = {}, replay = [], unwritable = [], before = {}, limit = 400 } = {}) {
  const { root, problem } = await readWorkflow(readFileSync(join(PLUGIN, `.coda/workflows/${name}.bpmn`), 'utf8'), name);
  assert.ok(!problem, problem);
  // 发起时写的文字就是这次运行的需求原文，用例自己写过的不动。
  w.change(now => { now.requirements[w.env.GITHUB_RUN_ID] ??= message; });
  const process_ = root.rootElements.find(e => e.$type === 'bpmn:Process'), of = (node, type) => (node.extensionElements?.values ?? []).filter(v => v.$type === `coda:${type}`);
  const defaults = Object.fromEntries(of(process_, 'Input').map(({ name, type, default: value }) => [name, type === 'agent' ? null : typedValue(value ?? '')]));
  assert.deepEqual(Object.keys(inputs).filter(key => !Object.hasOwn(defaults, key)), [], '宿主拒收流程没声明的输入');
  // 与宿主一样：每个节点的名字一开始就认得，还没有结果时是 null（joiners-instance 不会被读成 joiners 减 instance）。
  const everyone = list => list.flatMap(node => [node.id, ...everyone(node.flowElements ?? [])]);
  const context = { ...Object.fromEntries(everyone(process_.flowElements).map(id => [id, null])), inputs: { ...defaults, ...inputs }, run: { id: RUN, message, attempt: 1 }, vars, github: { event: { coda: { session: { agent: 'writer', model: 'opus', effort: 'high' }, sessionAgentImpl: 'writer' } } } };
  // 多实例的结果是列表，原样交给表达式；其余照引擎把输出里的 "true"、"false" 变成布尔值。
  const typed = values => ({ ...typedContext(values), ...Object.fromEntries(Object.entries(values).filter(([, one]) => Array.isArray(one))) });
  const value = (raw, local = {}) => typeof raw === 'string' && raw.startsWith('=') ? evaluate(raw.slice(1), typed({ ...context, ...local })).value : raw;
  const render = (raw, local = {}) => String(raw ?? '').replace(/\{\{([\s\S]*?)\}\}/g, (_, expression) => text(value(`=${expression}`, local)));
  const interrupted = [...replay], unwritten = [...unwritable], asked = [], path = [], pending = structuredClone(Object.fromEntries(Object.entries(answers).filter(([, a]) => Array.isArray(a) && a.every(x => typeof x !== 'function')))), queues = { ...answers, ...pending };

  const answerOf = (node, local) => {
    const card = { id: node.id, name: node.name, text: render(node.documentation?.[0]?.text, local), owner: node.assignee === 'user',
      choices: Object.fromEntries(of(node, 'Choice').map(choice => [choice.id, (choice.options ?? []).flatMap(option => option.$type === 'coda:OptionList' ? JSON.parse(value(option.value) || '[]') : [option])])) };
    asked.push(card);
    let given = queues[node.id];
    if (Array.isArray(given)) given = given.shift();
    if (typeof given === 'function') given = given(card);
    assert.ok(given, `没有给「${node.name}」（${node.id}）准备答复：\n${card.text}`);
    assert.ok(Object.hasOwn(card.choices, given.choice), `「${node.name}」没有选项 ${given.choice}`);
    return { result: 'completed', note: '', options: {}, inputs: {}, attachments: [], ...card.owner ? owner : agent, ...given, chose: Object.fromEntries(Object.keys(card.choices).map(id => [id, id === given.choice])) };
  };
  const script = async (node, more = {}, local = {}) => {
    const extra = Object.fromEntries(of(node, 'Env').map(({ name, value: raw }) => [name, text(value(raw, local))]));
    writeFileSync(w.env.GITHUB_OUTPUT, '');
    const cwd = node.checkout === false || !existsSync(w.at('repo')) ? w.root : w.at('repo');
    await new Promise((resolve, reject) => execFile('bash', ['-c', node.script], { cwd, env: { ...w.env, ...extra, ...more } }, (error, stdout, stderr) => { w.logs.push(stdout); return error ? reject(new Error(stderr || stdout)) : resolve(); }));
    // 两种写法都收：名字<<标记 的多行，与 名字=值 的单行。
    const found = Object.fromEntries([...readFileSync(w.env.GITHUB_OUTPUT, 'utf8').matchAll(/^([\w-]+)(?:<<([^\n]+)\n([\s\S]*?)\n\2|=(.*))$/gm)].map(([, key, , block, line]) => [key, typedValue(block ?? line)]));
    const declared = of(node, 'Output').map(output => output.name);
    assert.deepEqual(Object.keys(found).filter(key => !declared.includes(key)), [], `${node.id} 写了没声明的输出`);
    // 与宿主一样：声明了没写的输出是空串。
    return Object.fromEntries(declared.map(key => [key, found[key] ?? '']));
  };
  const act = (node, local) => {
    const params = Object.fromEntries(of(node, 'Param').map(({ name, value: raw }) => [name, value(raw, local)])), handle = actions[node.id] ?? actions[node.action ?? node.calledElement];
    assert.ok(handle, `没有给动作 ${node.action ?? node.calledElement}（${node.id}）准备结果`);
    return handle(params) ?? {};
  };
  // 多实例子流程：一份一份走，元素、loopCounter 与里面各节点的结果只在这一份里读得到；走完的结果是各份结束事件输出组成的列表。
  // 节点历史与引擎一样：子流程自己一个实例（没有 iteration），每份一个（parent 是它，iteration 从 0），里面的节点的 parent 是那一份。
  let rounds = 0;
  const note = (id, instance) => w.change(now => { (now.history[id] ??= []).push(instance); });
  async function each(node) {
    const { inputCollection, inputElement } = node.loopCharacteristics, list = value(inputCollection), id = `${node.id}-${++rounds}`, given = [];
    assert.ok(Array.isArray(list) && list.length, `${node.id} 要一个不空的列表：空列表怎么走引擎没写，用网关绕开`);
    note(node.id, { executionId: id, state: 'completed' });
    for (const [i, item] of list.entries()) {
      note(node.id, { executionId: `${id}_${i}`, parent: id, iteration: i, state: 'completed' });
      const local = { ...Object.fromEntries(everyone(node.flowElements).map(inner => [inner, null])), loopCounter: i + 1, [inputElement]: item };
      const { end: _end, ...out } = await scope(node, { part: `${id}_${i}`, local, results: local });
      given.push(Object.fromEntries(Object.entries(out).map(([key, raw]) => [key, typedValue(raw)])));
    }
    return given;
  }
  async function scope(container, { part = null, local = {}, results = context } = {}) {
    const flows = container.flowElements;
    let node = flows.find(e => e.$type === 'bpmn:StartEvent');
    for (let steps = 0; steps < limit; steps++) {
      path.push(node.id);
      before[node.id]?.();
      let from = node;
      try {
        if (node.$type === 'bpmn:ScriptTask') {
          if (interrupted.includes(node.id)) { interrupted.splice(interrupted.indexOf(node.id), 1); await script(node, {}, local); }
          const lost = unwritten.indexOf(node.id);
          results[node.id] = await script(node, lost < 0 ? {} : { GITHUB_OUTPUT: join(w.root, unwritten.splice(lost, 1)[0], '不在的目录', 'outputs') }, local);
        }
        else if (['bpmn:ServiceTask', 'bpmn:CallActivity'].includes(node.$type)) results[node.id] = act(node, local);
        else if (node.$type === 'bpmn:SubProcess' && node.loopCharacteristics) results[node.id] = await each(node);
        else if (node.$type === 'bpmn:SubProcess') results[node.id] = await scope(node);
        else if (node.$type === 'bpmn:UserTask' && node.loopCharacteristics) results[node.id] = value(node.loopCharacteristics.inputCollection).map((item, i) => answerOf(node, { loopCounter: i + 1, [node.loopCharacteristics.inputElement]: item }));
        else if (node.$type === 'bpmn:UserTask') results[node.id] = answerOf(node);
        else if (node.$type === 'bpmn:EndEvent') return { end: node.id, ...Object.fromEntries(of(node, 'Output').map(({ name, value: raw }) => [name, text(value(raw, local))])) };
      } catch (error) {
        if (error.code === 'ERR_ASSERTION') throw error;
        from = flows.find(e => e.$type === 'bpmn:BoundaryEvent' && e.attachedToRef === node);
        if (!from) throw error;
        // 与引擎一样：失败的这一次没有输出，步骤上一轮成功时的结果还在。
        w.change(now => { (now.history[node.id] ??= []).push({ executionId: String(steps), ...part && { executionId: `${part}-${steps}`, parent: part }, state: 'failed', error: error.message, called: error.called ?? [] }); });
      }
      const out = flows.filter(e => e.$type === 'bpmn:SequenceFlow' && e.sourceRef === from);
      const flow = out.find(e => e.conditionExpression && value(e.conditionExpression.body, local) === true) ?? from.default ?? out.find(e => !e.conditionExpression);
      assert.ok(flow, `${from.id} 走不下去`);
      node = flow.targetRef;
    }
    assert.fail(`走了 ${limit} 步还没结束：${path.slice(-20).join(' → ')}`);
  }
  const end = await scope(process_);
  return { ...end, asked, path, context, cards: id => asked.filter(card => card.id === id), times: id => path.filter(step => step === id).length };
}

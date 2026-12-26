// The committed baseline of Claude's consistency check (consistency/baseline, made by consistency.test.mjs) and its mapping, without
// Nocturne: every gap G1–G11 has an entry whose status is that of the differences attributed to it, the probes the catalog asks two turns
// of are two turns or not applicable with a reason, and resource tools' differences are G4's.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { annotate, attribute, baselineHolds, called, IDENTITY_PROBES, movesConfined, ratchet, redact } from '../consistency.mjs';

const read = name => JSON.parse(readFileSync(new URL(`./consistency/${name}`, import.meta.url)));

test('基线报告对 G1–G11 各有条目，状态取自归给它的差异，未覆盖的写明原因，Markdown 与 JSON 同出', () => {
  baselineHolds(new URL('./consistency/', import.meta.url));
});

test('改名、删除探测：路径引号括起、只动本次运行目录里的夹具；越出本次运行目录时拒绝执行', async () => {
  await movesConfined(new URL('./consistency/', import.meta.url));
});

// A machine's identity as a run's entry gives it to redact: fixed, so these hold under any account on any host.
const MACHINE = { host: 'mac-7.local', user: 'tester', home: '/Users/tester' };

test('脱敏只换本次运行自己的临时根：系统临时目录里 Claude 后台任务的固定路径不动，换一个 TMPDIR 同一份报告照样过棘轮', () => {
  const committed = readFileSync(new URL('./consistency/baseline/report.json', import.meta.url), 'utf8');
  assert.match(committed, /"local": "[^"]*\/private\/tmp\/claude-\d+\/<tmp>\/<tmp>\/tasks\//);
  for (const tmp of ['/private/tmp', '/private/var/folders/ab/cd_ef/T']) {
    const written = redact(restored(committed, tmp, MACHINE), [`${tmp}/claude-consistency-<tmp>`, `${tmp}/claude-consistency-lender-<tmp>`], MACHINE);
    assert.deepEqual(ratchet(JSON.parse(committed), written), [], tmp);
    assert.equal(JSON.stringify(written, null, 2) + '\n', committed, tmp);
  }
});

// The committed baseline as a run on `machine` writes it before redaction, under `tmp`: each placeholder its value there.
const restored = (committed, tmp, machine) => JSON.parse(committed.replaceAll('<TMPDIR>', tmp).replaceAll('<hostname>', machine.host).replaceAll('<user>', machine.user));

test('脱敏只在身份上下文里换账号与短主机名：账号、主机是常见英文词时，还原成这个身份的基线脱敏后原样回到基线，不添待修', () => {
  const committed = readFileSync(new URL('./consistency/baseline/report.json', import.meta.url), 'utf8'), tmp = '/private/tmp';
  for (const user of ['root', 'user', 'fix', 'tester']) {
    const machine = { host: 'rig.local', user, home: user === 'root' ? '/root' : `/Users/${user}` };
    const written = redact(restored(committed, tmp, machine), [`${tmp}/claude-consistency-<tmp>`, `${tmp}/claude-consistency-lender-<tmp>`], machine);
    assert.deepEqual(ratchet(JSON.parse(committed), written), [], user);
    assert.equal(JSON.stringify(written, null, 2) + '\n', committed, user);
  }
});

// Host and account names that are also words of the recordings: `agent` a parameter of the tools declared (schema.required), `root`,
// `user`, `fix` words of their descriptions and results, `rig`, `box` ordinary words.
const MACHINES = [['agent.local', 'agent'], ['rig', 'root'], ['rig.local', 'user'], ['box.local', 'fix'], ['agent', 'tester']]
  .map(([host, user]) => ({ host, user, home: user === 'root' ? '/root' : `/Users/${user}` }));

test('脱敏：账号、主机名与工具参数名或常见词同名时，整份基线还原成这个身份再脱敏，原样回到基线，不添待修', () => {
  const committed = readFileSync(new URL('./consistency/baseline/report.json', import.meta.url), 'utf8'), tmp = '/private/tmp';
  for (const machine of MACHINES) {
    const written = redact(restored(committed, tmp, machine), [`${tmp}/claude-consistency-<tmp>`, `${tmp}/claude-consistency-lender-<tmp>`], machine);
    assert.deepEqual(ratchet(JSON.parse(committed), written), [], JSON.stringify(machine));
    assert.equal(JSON.stringify(written, null, 2) + '\n', committed, JSON.stringify(machine));
  }
});

test('脱敏：主机名不带点（Linux 出借机常见，如 rig）时，hostname 与 uname 探测的基线回放脱敏后原样回到基线，不添待修', () => {
  const committed = readFileSync(new URL('./consistency/baseline/report.json', import.meta.url), 'utf8'), tmp = '/private/tmp';
  const machine = { host: 'rig', user: 'tester', home: '/Users/tester' }, probes = ['command.hostname', 'command.uname'];
  const only = report => ({ ...report, differences: report.differences.filter(item => probes.includes(item.probe)) });
  const written = redact(only(restored(committed, tmp, machine)), [`${tmp}/claude-consistency-<tmp>`], machine);
  assert.deepEqual(ratchet(only(JSON.parse(committed)), written), []);
  assert.deepEqual(written, only(JSON.parse(committed)));
});

test('脱敏：普通句子里与账号、短主机名同名的词保持原文，HOME、/Users 与 /home 下的账号段、账号@主机、USER= 与 uid 里的账号照换', () => {
  const item = (local, borrowed, probe, path) => ({ probe, request: `${probe}#0`, path, local, borrowed, class: 'fix' });
  // In the tool result of a probe whose output is the machine's identity (the whole value, the node name of uname as well), unless
  // another place is given.
  const values = (machine, local, borrowed, probe = 'command.hostname', path = '/messages/77/parts/1/content') => {
    const [redacted] = redact({ differences: [item(local, borrowed, probe, path)] }, [], machine).differences;
    return [redacted.local, redacted.borrowed];
  };
  const root = { host: 'rig.local', user: 'root', home: '/root' };
  assert.deepEqual(values(root, 'an independent root session on the rig', ['/root/x', 'root@rig', 'root@rig.local:/root', 'root', 'rig']),
    ['an independent root session on the rig', ['<home>/x', '<user>@<hostname>', '<user>@<hostname>:<home>', '<user>', '<hostname>']]);
  assert.deepEqual(values(root, 'USER=root\nLOGNAME=root uid=0(root) gid=0(root)', 'Darwin rig.local 27.2.0 rig.localdomain /x/root /rootfs'),
    ['USER=<user>\nLOGNAME=<user> uid=0(<user>) gid=0(root)', 'Darwin <hostname> 27.2.0 rig.localdomain /x/root /rootfs']);
  // A host name without a dot: the whole value, with blanks, line ends or their escapes around it, and the node name uname gives.
  const rig = { host: 'rig', user: 'tester', home: '/Users/tester' };
  assert.deepEqual(values(rig, ['rig\r', ' rig\n', JSON.stringify({ output: 'rig\n' }), 'Linux rig 6.8.0 x86_64', 'Darwin rig 27.2.0'],
    ['the rig is up', 'rig\\\\n', JSON.stringify({ output: 'the rig\n' }), 'Linux rig', 'Darwin rigs 27.2.0']),
    [['<hostname>\r', ' <hostname>\n', JSON.stringify({ output: '<hostname>\n' }), 'Linux <hostname> 6.8.0 x86_64', 'Darwin <hostname> 27.2.0'],
      ['the rig is up', 'rig\\\\n', JSON.stringify({ output: 'the rig\n' }), 'Linux rig', 'Darwin rigs 27.2.0']]);
  // Anywhere else — another probe, or the tools an identity probe declares — a value that is only the name stays: a tool's parameter,
  // an enum value, a word, a uname line quoted; what its shape shows to be the identity is still replaced.
  assert.ok(!IDENTITY_PROBES.includes('file.workspace-read'));
  const agent = { host: 'agent.local', user: 'agent', home: '/Users/agent' }, required = ['requestId', 'agent', 'prompt'];
  const declared = { schema: { required, properties: { agent: { enum: ['agent', 'session'] } } } };
  assert.deepEqual(values(agent, declared, ['agent', ' agent\n', JSON.stringify({ output: 'agent\n' })], 'command.hostname', '/tools/mcp__coda__spawn'),
    [declared, ['agent', ' agent\n', JSON.stringify({ output: 'agent\n' })]]);
  assert.deepEqual(values(rig, 'Linux rig 6.8.0 x86_64', ['rig', 'tester', 'rig.local', '@rig', '/Users/tester/x'], 'file.workspace-read'),
    ['Linux rig 6.8.0 x86_64', ['rig', 'tester', '<hostname>', '@<hostname>', '<home>/x']]);
  // Not a uname line, a quoted word of prose, a key of a JSON text: the same word stays.
  assert.deepEqual(values(rig, 'The Linux rig is ready to use.', ['Use the "rig" to lift the load.', JSON.stringify({ rig: 'available' })]),
    ['The Linux rig is ready to use.', ['Use the "rig" to lift the load.', JSON.stringify({ rig: 'available' })]]);
  // Quoted assignments, the quotes kept, as a shell prints them and as a JSON text holds them; a value the name only begins stays.
  assert.deepEqual(values(rig, 'USER="tester" LOGNAME=\'tester\'', [JSON.stringify({ output: 'USER="tester"\n' }), 'USER="testers"']),
    ['USER="<user>" LOGNAME=\'<user>\'', [JSON.stringify({ output: 'USER="<user>"\n' }), 'USER="testers"']]);
  assert.deepEqual(values(rig, 'USER="tester backup"', "LOGNAME='tester/backup'"), ['USER="tester backup"', "LOGNAME='tester/backup'"]);
  const fix = { host: 'rig', user: 'fix', home: '/Users/fix' };
  assert.deepEqual(values(fix, 'errors to fix, then fix it', ['/Users/fix/x', '/home/fix', 'fix@host', 'rig.local', 'see @rig', 'the rig is up']),
    ['errors to fix, then fix it', ['<home>/x', '/home/<user>', '<user>@host', '<hostname>', 'see @<hostname>', 'the rig is up']]);
  const user = { host: 'rig.local', user: 'user', home: '/var/empty' };
  assert.deepEqual(values(user, '{"role":"user","text":"the user said"}', ['/home/user/x', '/Users/user', 'user@host', '/home/username']),
    ['{"role":"user","text":"the user said"}', ['/home/<user>/x', '/Users/<user>', '<user>@host', '/home/username']]);
});

test('脱敏：身份探测一侧缺整个片段或整条消息时，其中调用结果的输出照样换成 <hostname>，其余字段只按全局规则', () => {
  const machine = { host: 'rig', user: 'tester', home: '/Users/tester' };
  // The output as the results of Claude's own Bash and of the controller's bash (a JSON text) hold it; a text part beside them.
  const results = output => [{ type: 'result', name: 'Bash', content: output, isError: false },
    { type: 'result', name: 'mcp__controller__workspace__bash', content: [{ type: 'text', text: JSON.stringify({ output }) }], isError: false }];
  const message = output => ({ role: 'user', parts: [{ type: 'text', text: 'rig' }, ...results(output)] });
  const item = (path, local) => ({ probe: 'command.hostname', request: 'command.hostname#0', path, local, borrowed: null, absent: 'borrowed', class: 'fix' });
  const report = output => ({ differences: [item('/messages/0/parts/1', results(output)[0]), item('/messages/0/parts/2', results(output)[1]),
    item('/messages/0', message(output))] });
  assert.deepEqual(redact(report('rig\n'), [], machine), report('<hostname>\n'));
  // A tool one side declares, whose schema's default has the shape of a result: no message, so it stays as it is.
  const declared = { probe: 'command.hostname', request: 'command.hostname#0', path: '/tools/probe_tool', absent: 'borrowed', class: 'fix', borrowed: null,
    local: { description: 'A probe tool.', schema: { type: 'object', properties: { last: { type: 'object', default: { type: 'result', content: 'rig' } } } } } };
  const tools = { differences: [declared] }, written = redact(tools, [], machine);
  assert.deepEqual(written, tools);
  assert.deepEqual(ratchet(tools, written), []);
});

test('脱敏只换差异取值里作为完整名字出现的机器身份：键名、报告自己的字段、含同样片段的词与路径不动，新的待修照样拦下', () => {
  const machine = { host: 'mac.local', user: 'fix', home: '/Users/fix' }, roots = ['/tmp/run-ab'];
  const item = (local, borrowed, probe = 'fix.probe', path = '/tools/fix') => ({ probe, request: `${probe}#0`, path, local, borrowed, class: 'fix', gap: 'G3' });
  const report = { meta: { local: 'fix on mac.local' }, coverage: [{ gap: 'G3', status: 'differs', fix: 2 }], differences: [
    item({ fix: 'fix', prefix: 'prefix fixture fix-up fix.js fix_2 refix' }, ['uid=501(fix) gid=20', '/Users/fix/x', '/Users/fixture/x', 'the fix.', '/home/fix/x'], 'command.id', '/messages/73/parts/1/content'),
    item('Darwin mac.local 27.2.0 imac.local mac.localdomain mac.local.', '/tmp/run-ab /tmp/run-ab/checkout /tmp/run-abc /x/tmp/run-ab /tmp/run-ab.d\n/tmp/run-ab'),
    // A tool result that is JSON text (the controller's bash): its escapes `\n`, `\t` are no letters of a name.
    item('mac.local', [{ type: 'text', text: JSON.stringify({ output: '\nmac.local\n\tfix@mac.local\n/tmp/run-ab/x\nnmac.local' }) }]),
    // An escaped newline before each name, and a backslash itself (`\\` in JSON) and then `n`, which is no escape.
    item(JSON.stringify({ output: '\nmac.local\nfix@x\n/tmp/run-ab/x' }), JSON.stringify({ output: '\\nmac.local\\nfix@x\\n/tmp/run-ab/x' })),
  ] };
  const redacted = redact(report, roots, machine);
  assert.deepEqual(redacted, { ...report, differences: [
    item({ fix: '<user>', prefix: 'prefix fixture fix-up fix.js fix_2 refix' }, ['uid=501(<user>) gid=20', '<home>/x', '/Users/fixture/x', 'the fix.', '/home/<user>/x'], 'command.id', '/messages/73/parts/1/content'),
    item('Darwin <hostname> 27.2.0 imac.local mac.localdomain <hostname>.', '<TMPDIR>/run-ab <TMPDIR>/run-ab/checkout /tmp/run-abc /x/tmp/run-ab /tmp/run-ab.d\n<TMPDIR>/run-ab'),
    item('<hostname>', [{ type: 'text', text: JSON.stringify({ output: '\n<hostname>\n\t<user>@<hostname>\n<TMPDIR>/run-ab/x\nnmac.local' }) }]),
    item(JSON.stringify({ output: '\n<hostname>\n<user>@x\n<TMPDIR>/run-ab/x' }), JSON.stringify({ output: '\\nmac.local\\nfix@x\\n/tmp/run-ab/x' })),
  ] });
  // A 「待修」 the baseline does not have stays one when the user's name is the class it has.
  assert.deepEqual(ratchet({ differences: [] }, redacted).map(entry => entry.now), [1, 1, 1, 1]);
});

test('G5 取自 mcp__coda__status 的实际调用结果：借用侧转发失败或缺结果时是未完成，结果里的差异归 G5，不报无差异', () => {
  const report = read('baseline/report.json'), gaps = read('gaps.json');
  // A side's mcp.list-call: the request carrying the status call's result as its last message, or none.
  const recording = status => ({ exchanges: status ? [{ kind: 'turn', script: 'mcp.list-call', step: 2,
    view: { messages: [{ role: 'user', parts: [{ type: 'text', text: 'coda-step:mcp.list-call' }] }, { role: 'user', parts: [{ type: 'result', name: 'mcp__coda__status', ...status }] }] } }] : [] });
  const ok = { content: [{ type: 'text', text: '{"now":"<time>Z","children":[]}' }], isError: false };
  const failed = { content: 'MCP error -32000: Connection closed', isError: true };
  const item = (path, local, borrowed) => ({ probe: 'mcp.list-call', category: 'mcp', request: 'mcp.list-call#2', path, local, borrowed, repeats: 1, class: 'fix' });
  const forwarded = [item('/messages/1/parts/0/content', ok.content, failed.content), item('/messages/1/parts/0/isError', false, true)];
  const run = (local, borrowed, extra = []) => {
    const results = called({ local: recording(local), borrowed: recording(borrowed) }, gaps.results);
    const attributed = attribute({ ...report, results, differences: [...report.differences, ...extra] }, gaps);
    const row = gap => attributed.coverage.find(row => row.gap === gap);
    return { results, g5: row('G5'), g3: row('G3').fix, gaps: attributed.differences.slice(report.differences.length).map(item => item.gap),
      md: annotate(attributed, '', gaps.notes).markdown };
  };
  const baseline = report.coverage.find(row => row.gap === 'G5');
  assert.deepEqual(run(ok, ok).g5, baseline);
  assert.deepEqual(run(ok, ok).results.G5.borrowed, { result: 'ok', request: 'mcp.list-call#2', at: '/messages/1' });
  // The borrowed side's forwarder fails: the differences in its result are G5's, not G3's, and G5 is not done.
  const broken = run(ok, failed, forwarded);
  assert.equal(broken.results.G5.borrowed.result, 'error');
  assert.deepEqual([broken.gaps, broken.g5.status, broken.g5.fix, broken.g3], [['G5', 'G5'], 'incomplete', 2, run(ok, ok).g3]);
  assert.match(broken.md, /^\| G5 \| 未完成 \|/m);
  // No result on the borrowed side, or the same failure on both (no difference at all): never 「无差异」.
  assert.deepEqual([run(ok, null).results.G5.borrowed, run(ok, null).g5.status], [{ result: 'missing' }, 'incomplete']);
  assert.equal(run(failed, failed).g5.status, 'incomplete');
});

test('映射：跨轮探测是两轮，用到的工具都是录到的工具声明里的', () => {
  const { probes } = read('mapping.json'), report = read('baseline/report.json');
  assert.equal(probes['cross-turn.background'].turns.length, 2);
  // Each tool a step calls is declared by one side or the other (the report has a declaration that differs, and both sides' tool
  // order), but for the controller's, which a lent session no longer has, the resource tools, which neither side declares and
  // mcp.resources calls to show just that, and the Coda tool ToolSearch loads first.
  const first = report.differences.filter(item => item.probe === 'declare.first-turn');
  const declared = new Set([...first.filter(item => item.path === '/toolOrder').flatMap(item => [...item.local, ...item.borrowed]),
    ...first.filter(item => item.path.startsWith('/tools/')).map(item => item.path.split('/')[2])]);
  const called = new Set(Object.values(probes).flatMap(entry => [entry.steps ?? [], ...entry.turns ?? []].flat(2)).map(call => call.name));
  assert.deepEqual([...called].filter(name => !declared.has(name)).sort(), ['ListMcpResourcesTool', 'ReadMcpResourceTool',
    'mcp__coda__status', 'mcp__controller__workspace__bash', 'mcp__controller__workspace__read_file', 'mcp__controller__workspace__write_file']);
});

test('归属：资源类工具的声明或调用结果一侧不同，归 G4，G4 观察到差异', () => {
  const report = read('baseline/report.json'), gaps = read('gaps.json');
  const declared = { probe: 'declare.first-turn', category: 'declarations', request: 'declare.first-turn#0', path: '/tools/ListMcpResourcesTool',
    local: { description: 'Lists available resources from configured MCP servers.', schema: {} }, borrowed: null, absent: 'borrowed', repeats: 1, class: 'fix' };
  const called = { probe: 'mcp.resources', category: 'mcp', request: 'mcp.resources#1', path: '/messages/131/parts/0/content',
    local: '[]', borrowed: '<tool_use_error>Error: No such tool available: ListMcpResourcesTool.</tool_use_error>', repeats: 1, class: 'fix' };
  for (const extra of [[declared], [called], [declared, called]]) {
    const { coverage, differences } = attribute({ ...report, differences: [...report.differences, ...extra] }, gaps);
    assert.deepEqual(differences.slice(-extra.length).map(item => item.gap), extra.map(() => 'G4'));
    const g4 = report.coverage.find(row => row.gap === 'G4');
    assert.deepEqual(coverage.find(row => row.gap === 'G4'), { ...g4, status: 'differs', fix: g4.fix + extra.length });
    assert.equal(coverage.find(row => row.gap === 'G3').fix, report.coverage.find(row => row.gap === 'G3').fix);
  }
});

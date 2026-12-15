// A lent agy's commands, for real (layer-fixture.mjs): the policy's `guest.exec` rules give the shell agy runs a command with to
// the project machine, through this adapter (agent/files-provider.mjs) and the isolated runtime's MCP callback. The project
// machine is fake-project-files.mjs (the backend's contract, processes run for real), or, with CODA_TEST_CODA_BACKEND (a coda
// checkout's `backend` at 972f0b1 or later, its packages installed), the backend's own callback handling, commands and all, over
// a real checkout. agy's model is a local fake; no model request leaves the machine.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { filesProvider } from '../../../plugins/antigravity/agent/files-provider.mjs';
import { fileDigest } from '../../../plugins/antigravity/agent/layer.mjs';
import { FILES_SERVER, fakeProject, forwardTo, refusal } from './fake-project-files.mjs';
import { BACKEND, LAYER, WS, command, edit, exec, lend, read, skip } from './layer-fixture.mjs';

const KiB = 1024, MiB = 1024 * KiB;
const until = async (check, ms = 60_000) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await delay(20); };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// agy's command result: what the command wrote, and its exit code.
function ran(result) {
  assert.equal(typeof result?.output, 'string', JSON.stringify(result));
  return { output: result.output.split('Command output:\n')[1] ?? '', code: Number(result.output.match(/exited with code (\d+)/)?.[1] ?? 0) };
}
const failedToRun = result => /Command failed to run: fork\/exec \/bin\/zsh: (.*)\./.exec(result.output)?.[1];
// The first command the project machine ran, once what it wrote first (`marker`) has gone back through the callback: its id and pid.
async function started(project, marker = 'started') {
  await until(() => project.told[project.spawned[0]?.id]?.includes(marker), 30_000);
  assert.ok(project.told[project.spawned[0]?.id]?.includes(marker), `${marker} 没有经回调交出`);
  return project.spawned[0];
}
// One call of the project machine's file tools, made as the adapter makes it but by the test: its result.
const direct = async (project, op, args) => {
  const answer = await forwardTo(project.url)(JSON.stringify({ server: FILES_SERVER, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'files__' + op, arguments: args } }) }), AbortSignal.timeout(10_000));
  return JSON.parse(JSON.parse(answer.body).result.content[0].text);
};

test('agy runs its commands at the project machine: output and exit codes back, approvals, the safe mode, a cancel, retries, no keychain', { skip, timeout: 600_000 }, async t => {
  const project = await fakeProject(t, { 'notes.txt': 'hello\n', 'src/a.js': 'a\n' });
  project.turn = false;
  const session = await lend(t, { callback: project.url, turn: on => { project.turn = on; }, cancelled: () => project.endTurn(), scripts: {
    RUN: [command('ls; echo layer-$((6*7))'), command('printf "written by agy\\n" > made.txt && cat made.txt')],
    FAIL: [command('echo failing >&2; exit 7')],
    RETRY: [command('echo retried-$((6*7)); exit 4')],
    LARGE: [command('seq 1 200000')],
    APPROVED: [command('echo approved')],
    DECLINED: [command('echo declined')],
    WAITING: [command('echo never')],
    SAFE: [command('echo safe')],
  } });

  // 1. ls, echo, a file written and read: each a zsh at the project machine, in the workspace.
  const [listed, made] = await session.prompt('RUN');
  assert.deepEqual(ran(listed), { output: 'notes.txt\nsrc\nlayer-42\n', code: 0 });
  assert.deepEqual(ran(made), { output: 'written by agy\n', code: 0 });
  assert.equal(await readFile(join(project.dir, 'made.txt'), 'utf8'), 'written by agy\n');
  assert.deepEqual(project.spawned.map(({ path, argv, cwd, stdin, stdout, stderr }) => ({ path, argv, cwd, stdin, stdout, stderr }))[0],
    { path: '/bin/zsh', argv: ['zsh', '-c', 'ls; echo layer-$((6*7))'], cwd: '', stdin: 'pipe', stdout: 'pipe', stderr: 'stdout' });
  // Only what agy sets for its commands goes along; not its HOME, TMPDIR or PATH in the guest.
  assert.deepEqual(Object.keys(project.spawned[0].env).sort(), ['GIT_PAGER', 'LANG', 'PAGER', 'TERM']);

  // 2. A failing command's exit code.
  assert.deepEqual(ran((await session.prompt('FAIL'))[0]), { output: 'failing\n', code: 7 });

  // 7. Each process call turned away once at the entrance (503), its output and end refused once for want of room (EAGAIN): asked
  // again, its output once, its exit code as it was. (A start refused EAGAIN at the project machine is not asked again: see
  // files-provider.test.mjs.)
  const refused = new Set(), spawnedBefore = project.spawned.length;
  const once = key => !refused.has(key) && !!refused.add(key);
  project.busy = op => ['output', 'wait'].includes(op) && once(op);
  project.full = op => ['spawn', 'output', 'wait'].includes(op) && once(op + ' 503');
  assert.deepEqual(ran((await session.prompt('RETRY'))[0]), { output: 'retried-42\n', code: 4 });
  assert.equal(refused.size, 5);
  assert.equal(project.spawned.length, spawnedBefore + 1);
  project.busy = project.full = () => false;

  // 6. A large output (1.3 MB), read as the guest's pipe takes it. (Turn after turn of more: the test of a long session below.)
  const outputs = project.calls.length;
  const [large] = await session.prompt('LARGE');
  assert.match(large.output, /\n200000\n/);
  assert.ok(project.calls.slice(outputs).filter(call => call.op === 'output').length > 2);

  // 3. Manual: the project machine holds the start for an approval; approved, it runs; declined, agy is told so; cancelled while
  // it waits, it never runs.
  let approval;
  project.hold = op => op === 'spawn' ? (approval = Promise.withResolvers()).promise : undefined;
  const approved = session.prompt('APPROVED');
  await until(() => approval);
  await delay(500);
  assert.ok(!project.spawned.some(spawned => spawned.argv[2] === 'echo approved'));
  approval.resolve();
  assert.deepEqual(ran((await approved)[0]), { output: 'approved\n', code: 0 });
  approval = undefined;
  const declined = session.prompt('DECLINED');
  await until(() => approval);
  approval.reject(refusal('EACCES', '审批被拒'));
  assert.equal(failedToRun((await declined)[0]), 'permission denied');
  approval = undefined;
  const waiting = session.prompt('WAITING', 'cancelled');
  await until(() => approval);
  await session.cancel();
  await waiting;
  await until(() => project.cancelled.some(call => call.op === 'spawn'));
  approval.resolve();
  await delay(500);
  assert.ok(!project.spawned.some(spawned => spawned.argv[2] === 'echo never'));
  project.hold = async () => {};

  // 4. Safe: no process starts.
  project.setMode('safe');
  assert.equal(failedToRun((await session.prompt('SAFE'))[0]), 'permission denied');
  assert.ok(!project.spawned.some(spawned => spawned.argv[2] === 'echo safe'));
  project.setMode('full');

  // 8. The keychain probe refused in the guest (EAGAIN), agy went on; every command was zsh at the project machine.
  const { report, events } = await session.audit();
  assert.equal(report.status, 'success');
  const execs = events.filter(event => /^(exec|remote)-/.test(event.op)).map(event => `${event.op} ${event.target} ${event.result}`);
  assert.ok(execs.includes('exec-refuse /usr/bin/security e35'), JSON.stringify(execs));
  assert.deepEqual([...new Set(execs.filter(line => line.startsWith('remote-spawn')))].sort(),
    ['remote-spawn /bin/zsh allow', 'remote-spawn /bin/zsh cancelled', 'remote-spawn /bin/zsh e13'].sort());
  t.diagnostic(`exec 审计：${JSON.stringify(Object.entries(Object.groupBy(execs, line => line)).map(([key, list]) => `${key}×${list.length}`))}`);
});

// 5. The turn cancelled as its command runs: agy ends the command's process tree (the Layer answers the sysctl it asks of it,
// agent-layer 12cfd0a) and the turn is cancelled; the project machine ends the turn's process (the backend does as the cancel passes
// it). The same session, its Layer the same, goes on to its next turn.
test('a turn cancelled as its command runs is cancelled, the project machine\'s process ends, and the session\'s next turn completes', { skip, timeout: 300_000 }, async t => {
  const project = await fakeProject(t, { 'notes.txt': 'hello\n' });
  const session = await lend(t, { callback: project.url, cancelled: () => project.endTurn(), scripts: {
    RUNNING: [command('echo started; sleep 30; echo late', 10_000)],
    NEXT: [command('echo next-$((6*7))')],
  } });
  const running = session.prompt('RUNNING', 'cancelled');
  await until(() => project.spawned.length);
  const { pid } = project.spawned[0];
  assert.ok(alive(pid));
  await delay(500);
  await session.cancel();
  await running;
  await until(() => !alive(pid), 10_000);
  assert.ok(!alive(pid));
  assert.deepEqual(ran((await session.prompt('NEXT'))[0]), { output: 'next-42\n', code: 0 });
  assert.deepEqual(project.running(), []);
  const { report } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
});

// Manual: the project machine holds a start for its approval past the 10 s the friend stream's MCP callbacks once had at most;
// approved after 12 s, the command runs and its output and exit code come back to agy, nothing given up on the way.
test('a start approved after 12 s runs, its output and exit code back to agy', { skip, timeout: 120_000 }, async t => {
  const project = await fakeProject(t);
  const session = await lend(t, { callback: project.url, scripts: { APPROVED: [command('echo approved-late; exit 3', 60_000)] } });
  let approval;
  project.hold = op => op === 'spawn' ? (approval = Promise.withResolvers()).promise : undefined;
  const approved = session.prompt('APPROVED');
  await until(() => approval);
  const asked = Date.now();
  await delay(12_000);
  assert.deepEqual(project.spawned, []);
  approval.resolve();
  assert.deepEqual(ran((await approved)[0]), { output: 'approved-late\n', code: 3 });
  assert.ok(Date.now() - asked >= 12_000);
  assert.deepEqual(project.cancelled, []);
  const { report } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
});

// A command that writes nothing for 15 s, then writes and exits: its output read as it comes, its end asked for in bounded waits
// (each answered EAGAIN at its timeout while it runs). agy waits for it at most 10 s (WaitMsBeforeAsync) before it goes on in the
// background; as it ends, agy tells the model its output and exit code.
test('a command silent for 15 s, then writing and exiting: agy gets its output and exit code', { skip, timeout: 120_000 }, async t => {
  const project = await fakeProject(t);
  const session = await lend(t, { callback: project.url, scripts: { SILENT: [command('sleep 15; echo after-silence; exit 4', 10_000)] } });
  const began = Date.now();
  assert.match((await session.prompt('SILENT'))[0].output, /running as a background task/);
  assert.ok(Date.now() - began >= 15_000);
  const ended = session.heard.find(said => said.includes('finished with result'));
  assert.match(ended, /Command exited with code 4\.\n\nCommand output:\nafter-silence\n/);
  // Its end asked for again as each wait timed out.
  const waits = project.calls.filter(call => call.op === 'wait').length;
  assert.ok(waits > 1, `${waits} 次 wait`);
  assert.deepEqual(project.cancelled, []);
  const { report } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
});

// A revocation as a command runs: the project machine ends the processes of the authorization gone (as the backend does) and
// answers every file operation and start after it ESTALE (reads and writes through agy: layer-files.test.mjs; a start asked of it:
// files-provider.test.mjs). agy is told its command ended; its next start is refused, the Layer finding the workspace, its working
// directory, stale before any start is asked; the session ends as agy does, not failed (Layer 125).
test('a revocation ends the running command and refuses the next start; the session does not fail', { skip, timeout: 120_000 }, async t => {
  const project = await fakeProject(t);
  const session = await lend(t, { callback: project.url, scripts: {
    RUNNING: [command('echo started; sleep 30; echo late', 20_000)], REVOKED: [command('echo after')],
  } });
  const running = session.prompt('RUNNING');
  const { pid } = await started(project);
  project.revoke();
  await until(() => !alive(pid), 10_000);
  assert.ok(!alive(pid), 'the revoked command is ended');
  const { output } = ran((await running)[0]);
  assert.match(output, /^started\n/);
  assert.doesNotMatch(output, /late/);
  assert.match((await session.prompt('REVOKED'))[0].output, new RegExp(`Command failed to run: ${WS}: no such directory`));
  assert.equal(project.spawned.length, 1);
  const { report, mount } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
  assert.ok(mount.some(event => event.result === 'e70'), JSON.stringify(mount));
});

// A new generation (the mode or policy changed at the project machine; `setMode` to the same mode moves it on alone): the file
// versions and the processes of the one before are let go there, as the backend lets them go. agy's edit, made on a version of
// the old one, fails; its command of the old one ends, and that process and the version agy read, asked again once all of it
// settled, are gone; what agy does next, under the new one, goes through.
test('a new generation lets the old file versions and processes go; what follows under the new one goes through', { skip, timeout: 180_000 }, async t => {
  const NOTES = 'line one\nthe word BEFORE stays here\n';
  const project = await fakeProject(t, { 'notes.txt': NOTES });
  const session = await lend(t, { callback: project.url, scripts: {
    STALE: [edit('notes.txt', 'BEFORE', 'STALE')],
    RUNNING: [read('notes.txt'), command('echo started; sleep 300; echo late', 10_000)],
    AFTER: [edit('notes.txt', 'BEFORE', 'AFTER'), command('echo after-$((6*7))')],
  } });
  const generation = project.generation;
  // The generation moves on as agy's commit, made on the version it read, is on its way.
  project.hold = op => { if (op === 'commit') { project.hold = async () => {}; project.setMode('full'); } };
  const [stale] = await session.prompt('STALE');
  assert.ok(typeof stale.error === 'string' && stale.error.length > 0, JSON.stringify(stale));
  assert.equal(project.generation, generation + 1);
  assert.equal(project.content('notes.txt'), NOTES);
  const running = session.prompt('RUNNING');
  const { id, pid } = await started(project);
  const { version } = project.calls.findLast(call => call.op === 'read' && call.path === 'notes.txt');
  project.setMode('full');
  // What was in flight on the old process settles (its output's end and its own told to the Layer, the process then forgotten),
  // and the old generation's process handle and file version, asked anew under the new one, are no more.
  await until(() => !project.known(id), 10_000);
  assert.deepEqual(await direct(project, 'wait', { process: id, timeout: 100 }), { error: 'ESRCH', generation: generation + 2 });
  assert.deepEqual(await direct(project, 'read', { path: 'notes.txt', version, offset: 0, length: 10 }), { error: 'ESTALE', generation: generation + 2 });
  assert.ok(!alive(pid), 'the command of the old generation is ended');
  const [notes, ended] = await running;
  assert.match(notes.output, /the word BEFORE stays here/);
  assert.doesNotMatch(ran(ended).output, /late/);
  // New handles, as agy takes them under the new generation, go through.
  const [edited, after] = await session.prompt('AFTER');
  assert.match(edited.output, /Made 1 replacement/);
  assert.equal(project.content('notes.txt'), NOTES.replace('BEFORE', 'AFTER'));
  assert.deepEqual(ran(after), { output: 'after-42\n', code: 0 });
  const { report, events } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
  const commits = events.filter(event => event.target === 'notes.txt' && /^mount-(commit|close)$/.test(event.op)).map(event => `${event.op} ${event.result}`);
  assert.ok(commits.some(line => line.endsWith('e70')) && commits.includes('mount-commit allow'), JSON.stringify(commits));
});

// A long session: a command writing about 3 MB (seq 1 450000) turn after turn, in one Layer. Each output comes whole and the
// session goes on: the policy's memory (anonMiB) and budgets (pipe, calls, exits, eventWork) carry it, where the Layer's defaults
// end it with 125 within three turns (agent/layer-policy.json `limits`).
test('a command writing about 3 MB, turn after turn: each output whole, the session goes on', { skip, timeout: 900_000 }, async t => {
  const project = await fakeProject(t);
  const session = await lend(t, { callback: project.url, scripts: { BIG: [command('seq 1 450000', 60_000)], SMALL: [command('echo still-here')] } });
  for (let turn = 1; turn <= 6; turn++) {
    const { output, code } = ran((await session.prompt('BIG')).at(-1));
    assert.equal(code, 0);
    assert.match(output, /\n449999\n450000\n$/);
    t.diagnostic(`第 ${turn} 轮：${output.length} 字节`);
  }
  assert.deepEqual(ran((await session.prompt('SMALL'))[0]), { output: 'still-here\n', code: 0 });
  const { report } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
  t.diagnostic(`用量：${JSON.stringify(report.trace)}`);
});

// A path the policy does not declare is not there for agy, as on any system (ENOENT; agent-layer 12cfd0a), and the session goes on.
test('a path the policy does not declare is not there for agy (ENOENT), and the session goes on', { skip, timeout: 300_000 }, async t => {
  const project = await fakeProject(t, { 'notes.txt': 'hello\n' });
  const session = await lend(t, { callback: project.url, scripts: { OUTSIDE: [read('/opt/coda-undeclared/notes.txt', '')], INSIDE: [read('notes.txt')] } });
  const [outside] = await session.prompt('OUTSIDE');
  // ENOENT as Go says it (fs.ErrNotExist).
  assert.match(outside.error, /file does not exist/);
  assert.match((await session.prompt('INSIDE'))[0].output, /hello/);
  const { report, events } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
  assert.ok(events.some(event => event.result === 'undeclared'), JSON.stringify(events.filter(event => event.result !== 'allow').slice(0, 40)));
});

// A guest that starts a program at the project machine with a pipe at each end, as a C program does (posix_spawn): `probe <input
// bytes> <program> <argv…>` writes it that much input, counts and hashes (FNV-1a) its output.
const PROBE = `
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;
static void put(int fd, const char *p, size_t n) { while (n) { ssize_t w = write(fd, p, n); if (w <= 0) exit(3); p += w; n -= w; } }
int main(int argc, char **argv) {
  if (chdir("${WS}")) return 4;
  size_t size = strtoul(argv[1], 0, 10);
  int in[2], out[2];
  if (pipe(in) || pipe(out)) return 5;
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, in[0], 0);
  posix_spawn_file_actions_adddup2(&fa, out[1], 1);
  posix_spawn_file_actions_adddup2(&fa, out[1], 2);
  posix_spawn_file_actions_addclose(&fa, in[0]);
  posix_spawn_file_actions_addclose(&fa, in[1]);
  posix_spawn_file_actions_addclose(&fa, out[0]);
  posix_spawn_file_actions_addclose(&fa, out[1]);
  pid_t pid;
  int e = posix_spawn(&pid, argv[2], &fa, 0, argv + 3, environ);
  if (e) { fprintf(stderr, "spawn %d\\n", e); return 6; }
  close(in[0]);
  close(out[1]);
  static char buf[1 << 20];
  for (size_t at = 0; at < size; at += sizeof buf) {
    size_t n = size - at < sizeof buf ? size - at : sizeof buf;
    for (size_t i = 0; i < n; i++) buf[i] = (char)(((at + i) * 7) % 251);
    put(in[1], buf, n);
  }
  close(in[1]);
  ssize_t r;
  unsigned long long total = 0, hash = 14695981039346656037ULL;
  while ((r = read(out[0], buf, sizeof buf)) > 0)
    for (ssize_t i = 0; i < r; i++, total++) hash = (hash ^ (unsigned char)buf[i]) * 1099511628211ULL;
  int status;
  waitpid(pid, &status, 0);
  printf("out %llu %016llx exit %d\\n", total, hash, WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
  return 0;
}
`;

const clang = process.platform === 'darwin' && await promisify(execFile)('xcrun', ['--find', 'clang']).then(() => false, () => '需要 Xcode clang');

// The probe as the guest of a Layer mounting the workspace of the project machine at `callback`, its `exec` rules `rules`: its
// standard output.
async function probe(t, callback, argv, rules) {
  const dir = await mkdtemp('/tmp/agy-probe-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const program = join(dir, 'probe');
  await new Promise((resolve, reject) => {
    const cc = execFile('xcrun', ['clang', '-arch', 'arm64', '-O1', '-o', program, '-x', 'c', '-'], error => error ? reject(error) : resolve());
    cc.stdin.end(PROBE);
  });
  const provider = await filesProvider(join(dir, 'p'), FILES_SERVER, forwardTo(callback));
  t.after(() => provider.close());
  const policy = join(dir, 'policy.json');
  await writeFile(policy, JSON.stringify({ guest: { argv: [program, ...argv], sha256: await fileDigest(program),
    random: true, nullDevice: true, hardware: { calls: 5_000_000, exits: 10_000_000 }, mount: { path: WS, provider: 'workspace' },
    exec: { rules, default: { action: 'refuse', errno: 'ENOENT' } } }, directories: ['ws'] }));
  const { stdout } = await exec(LAYER, ['guest', '-hardware', '-policy', policy, '-state', join(dir, 'state'), '-timeout', '60s',
    '-provider', `workspace=${provider.path}`]);
  assert.equal(JSON.parse((await exec(LAYER, ['verify', join(dir, 'state')])).stdout).status, 'success');
  return stdout;
}

// Input over 1 MiB, output too. With each process call now and then refused for room, nothing is lost or repeated.
test('a process\'s input and output over 1 MiB go through in order, in writes of at most 512 KiB, retried as refused', { skip: skip || clang, timeout: 120_000 }, async t => {
  const project = await fakeProject(t);
  let calls = 0, writes = 0;
  project.busy = op => ['output', 'wait'].includes(op) && ++calls % 3 === 0;
  project.full = op => (op === 'write' ? ++writes : ++calls) % 4 === 1;
  const size = 2 * MiB + 512 * KiB + 7;
  const stdout = await probe(t, project.url, [String(size), '/bin/sh', 'sh', '-c', 'cat > big.bin && cat big.bin && echo END'],
    [{ path: '/bin/sh', action: 'provider' }]);
  const expected = Buffer.alloc(size);
  for (let i = 0; i < size; i++) expected[i] = (i * 7) % 251;
  assert.deepEqual(await readFile(join(project.dir, 'big.bin')), expected);
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.concat([expected, Buffer.from('END\n')])) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  assert.equal(stdout, `out ${size + 4} ${hash.toString(16).padStart(16, '0')} exit 0\n`);
  // Every write within one callback's piece, all of them, in order. (This Layer writes what the guest's pipe holds, 64 KiB at a
  // time; a write of the protocol's 1 MiB is split as files-provider.test.mjs shows.)
  assert.equal(project.writes.reduce((sum, each) => sum + each, 0), size);
  assert.ok(Math.max(...project.writes) <= 512 * KiB, JSON.stringify(project.writes));
  assert.ok(calls >= 3 && writes >= 2, JSON.stringify({ calls, writes }));
  assert.equal(project.spawned.length, 1);
});

// The guest starts a script of the workspace by its path in the guest: the project machine, its checkout elsewhere, runs it.
test('a program of the workspace started by its guest path runs at the project machine, from the checkout\'s root', { skip: skip || clang, timeout: 120_000 }, async t => {
  const project = await fakeProject(t, { 'tool': '#!/bin/sh\necho "ran in $(pwd -P) with $1" > ran.txt\n' });
  await chmod(join(project.dir, 'tool'), 0o755);
  const stdout = await probe(t, project.url, ['0', `${WS}/tool`, 'tool', 'arg'], [{ prefix: `${WS}/`, action: 'provider' }]);
  assert.match(stdout, /^out 0 \w+ exit 0\n$/);
  assert.deepEqual(project.spawned.map(({ path, argv, cwd }) => ({ path, argv, cwd })), [{ path: 'tool', argv: ['tool', 'arg'], cwd: '' }]);
  assert.equal(await readFile(join(project.dir, 'ran.txt'), 'utf8'), `ran in ${await realpath(project.dir)} with arg\n`);
});

// The backend's own handling of the callback (isolated-adapter.mjs isolatedCallback over remote-mcp.mjs openRemoteMcp, its
// processes the session's commands of workspace-commands.mjs), as the project machine runs it, over a real git checkout: its
// callback `url`, `setTurn(id)` (the turn a call is made in, null for none), `end(turn)` its processes ended as a cancel ends them;
// `calls`, each tool call it answered: its tool and the error it was answered with, if any; `watch(onCall)`, each such call awaited
// by `onCall` before its answer is sent. `mode`: the mode the session's authorization selects.
async function backendProject(t, files, mode = 'full') {
  const backend = path => import(join(BACKEND, 'src', path));
  const [{ openRemoteMcp, FILES_SERVER: named }, { isolatedCallback }, { WorkspaceCommands }, { ProcessStart }, { ProcessWatch }, { Clock }] =
    await Promise.all(['components/session-config/remote-mcp.mjs', 'components/session-config/isolated-adapter.mjs',
      'components/session-config/workspace-commands.mjs', 'adapters/process-start.mjs', 'adapters/process-watch.mjs', 'adapters/clock.mjs'].map(backend));
  assert.equal(named, FILES_SERVER);
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'agy-backend-commands-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'checkout');
  await mkdir(checkout);
  for (const [path, content] of Object.entries(files)) await writeFile(join(checkout, path), content, { mode: 0o755 });
  const git = (...args) => promisify(execFile)('git', ['-c', 'user.name=Coda test', '-c', 'user.email=test@example.com', ...args], { cwd: checkout });
  await git('init', '-q');
  await git('add', '.');
  await git('commit', '-qm', 'start');
  const liveness = new ProcessWatch({ every: 100 });
  const manager = new WorkspaceCommands({ stateDir: join(temp, 'state'), packageRoot: BACKEND, start: new ProcessStart({}), clock: new Clock(), liveness, grace: 300 });
  const modes = ['safe', 'manual', 'auto', 'full'];
  const state = { active: true, checkout, participant: 'p', connectionGeneration: 'g', epoch: 0, selected: mode,
    parent: modes, policy: modes, grant: modes, supported: modes, allows: () => true };
  const bridge = await openRemoteMcp({ binding: { mode: 'remote-mcp' }, participant: 'p', connectionGeneration: 'g', checkout, current: () => state,
    commands: { manager, threadId: 't1', origin: () => null }, env: process.env });
  t.after(async () => { bridge.close(); await manager.stopForThread('t1', 'test over'); manager.close(); liveness.close(); });
  // As remote-runtime.mjs: what a call starts is the turn's it is made in, and ends as that turn is cancelled.
  let turn = null, onCall = () => {};
  const calls = [];
  const server = createServer(async (request, response) => {
    const body = await text(request), name = request.url.split('/').pop();
    // Given up on by the adapter (as Core's mcpCancel): not a response that was sent, which a process started goes on after.
    const stop = new AbortController();
    response.once('close', () => { if (!response.writableFinished) stop.abort(); });
    const answer = await isolatedCallback({ method: 'POST', body, server: name }, bridge, stop.signal, () => !!turn, () => {}, () => ({ gen: 1, turn }));
    const { params } = JSON.parse(body);
    if (params?.name) {
      const result = answer.status === 200 ? JSON.parse(JSON.parse(answer.body).result?.content?.[0]?.text ?? '{}') : {};
      // A wait that was told an end: its exit code (or signal) as well.
      const ended = params.name === 'files__wait' && !result.error ? { exit: result.exit ?? result.signal } : {};
      const call = { name: params.name, error: answer.status === 200 && result.error, ...ended };
      calls.push(call);
      await onCall(call);
    }
    response.writeHead(answer.status, answer.headers).end(answer.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/callback`, checkout, git, manager, calls, watch: watcher => { onCall = watcher; },
    setTurn: id => { turn = id; }, end: id => bridge.end({ turn: id }) };
}
const NO_BACKEND = 'CODA_TEST_CODA_BACKEND 未设置（coda 仓 972f0b1 起的 backend 目录，已装依赖）';

test('against the backend\'s own callbacks: commands run in a real checkout, exit codes back, an end waited for in bounded waits, a relative edit committed with git, a cancelled turn and the next', {
  skip: skip || (!BACKEND && NO_BACKEND), timeout: 600_000 }, async t => {
  const project = await backendProject(t, { 'notes.txt': 'line one\nthe word BEFORE stays here\n' });
  const { checkout, git, manager } = project;
  let current, turns = 0;
  const session = await lend(t, { callback: project.url,
    turn: on => project.setTurn(on ? current = `turn-${++turns}` : null), cancelled: () => project.end(current), scripts: {
      RUN: [command('ls && echo backend-$((6*7)) && printf "made\\n" > made.txt && cat made.txt')],
      FAIL: [command('echo failing; exit 5')],
      // Waits for its release (the file `go`), at most 30 s.
      SLOW: [command('for i in $(seq 600); do [ -e go ] && break; sleep 0.05; done; [ -e go ] && echo released || echo never-released')],
      RELATIVE: [command("cat notes.txt && sed -i '' s/BEFORE/AFTER/ notes.txt"), read('notes.txt'),
        command('git add notes.txt && git -c user.name=agy -c user.email=agy@example.com commit -qm "edit by agy" && git log -1 --format=%s')],
      RUNNING: [command('echo started; sleep 30', 10_000)],
      NEXT: [command('echo next-$((6*7))')],
    } });
  assert.deepEqual(ran((await session.prompt('RUN'))[0]), { output: 'notes.txt\nbackend-42\nmade\n', code: 0 });
  assert.equal(await readFile(join(checkout, 'made.txt'), 'utf8'), 'made\n');
  assert.deepEqual(ran((await session.prompt('FAIL'))[0]), { output: 'failing\n', code: 5 });
  // A command running past its waits: the backend answers each EAGAIN at its timeout (1 s), its end kept. The command is let go
  // only as the second such answer is sent; it ends within a poll (50 ms) of that, and one of the next 10 waits, those before it
  // still EAGAIN, is told its exit code. (Not let go in 30 s, the command ends by itself and says so.)
  const before = [], after = [];
  project.watch(async call => {
    if (call.name !== 'files__wait') return;
    if (before.length === 2) return after.push(call);
    before.push(call);
    if (before.length === 2) await writeFile(join(checkout, 'go'), '');
  });
  assert.deepEqual(ran((await session.prompt('SLOW'))[0]), { output: 'released\n', code: 0 });
  const refused = { name: 'files__wait', error: 'EAGAIN' };
  assert.deepEqual(before, [refused, refused]);
  const told = after.findIndex(call => !call.error);
  assert.ok(told >= 0 && told < 10, JSON.stringify(after));
  assert.deepEqual(after.slice(0, told + 1), [...Array(told).fill(refused), { name: 'files__wait', error: undefined, exit: 0 }]);
  project.watch(() => {});
  // 9. agy in the checkout's root: relative paths read and edited by its commands there, the change seen through the mount,
  // committed with git. (agy's own file tools take absolute paths only.)
  const [edited, notes, committed] = await session.prompt('RELATIVE');
  assert.deepEqual(ran(edited), { output: 'line one\nthe word BEFORE stays here\n', code: 0 });
  assert.match(notes.output, /the word AFTER stays here/);
  assert.deepEqual(ran(committed), { output: 'edit by agy\n', code: 0 });
  assert.equal((await git('show', 'HEAD:notes.txt')).stdout, 'line one\nthe word AFTER stays here\n');
  // 5. A cancel as the command runs: the turn is cancelled, the backend ends the turn's process, the session's next turn completes.
  const running = session.prompt('RUNNING', 'cancelled');
  let pid;
  await until(() => (pid = manager.tasks && [...manager.tasks.values()].find(task => task.meta?.command?.includes('sleep 30'))?.meta.pid));
  assert.ok(pid && alive(pid), 'the command runs');
  await delay(500);
  await session.cancel();
  await running;
  await until(() => !alive(pid), 10_000);
  assert.ok(!alive(pid));
  assert.deepEqual(ran((await session.prompt('NEXT'))[0]), { output: 'next-42\n', code: 0 });
  const { report } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
});

// Safe mode: the backend lists no start of a process (nor any file change), and the session starts all the same, with no commands.
// agy reads the workspace; its command's shell is refused at the lender (EACCES, logged), never asked of the backend; it goes on.
test('against the backend\'s own callbacks in safe mode: the session starts, reads the workspace, a command\'s start is EACCES at the lender, and it goes on', {
  skip: skip || (!BACKEND && NO_BACKEND), timeout: 300_000 }, async t => {
  const project = await backendProject(t, { 'notes.txt': 'line one\nthe word BEFORE stays here\n' }, 'safe');
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const session = await lend(t, { callback: project.url, turn: on => project.setTurn(on ? 'turn' : null), scripts: {
    READ: [read('notes.txt')], RUN: [command('echo ran > ran.txt')], AGAIN: [read('notes.txt')],
  } });
  assert.match((await session.prompt('READ'))[0].output, /the word BEFORE stays here/);
  assert.equal(failedToRun((await session.prompt('RUN'))[0]), 'permission denied');
  assert.match((await session.prompt('AGAIN'))[0].output, /the word BEFORE stays here/);
  assert.ok(logged.includes('Antigravity Layer 的进程启动没有转给项目机：这次授权不允许跑命令'), logged.join('\n'));
  assert.ok(!project.calls.some(call => call.name === 'files__spawn'), JSON.stringify(project.calls));
  assert.ok(project.calls.some(call => call.name === 'files__read' && !call.error), JSON.stringify(project.calls));
  await assert.rejects(readFile(join(project.checkout, 'ran.txt')), { code: 'ENOENT' });
  const { report, events } = await session.audit();
  assert.deepEqual([report.status, report.trace.result], ['success', 'exit-0']);
  assert.ok(events.some(event => event.op === 'remote-spawn' && event.result === 'e13'), JSON.stringify(events.filter(event => event.op?.startsWith('remote-'))));
});

// The guest starts a script of the workspace by its path in the guest; the backend, its checkout elsewhere, runs it from its root.
test('against the backend\'s own callbacks: a program of the workspace started by its guest path runs in the checkout', {
  skip: skip || clang || (!BACKEND && NO_BACKEND), timeout: 120_000 }, async t => {
  const project = await backendProject(t, { 'tool': '#!/bin/sh\necho "ran in $(pwd -P) with $1" > ran.txt\n' });
  project.setTurn('probe');
  const stdout = await probe(t, project.url, ['0', `${WS}/tool`, 'tool', 'arg'], [{ prefix: `${WS}/`, action: 'provider' }]);
  assert.match(stdout, /^out 0 \w+ exit 0\n$/);
  assert.equal(await readFile(join(project.checkout, 'ran.txt'), 'utf8'), `ran in ${project.checkout} with arg\n`);
  assert.deepEqual(project.calls.filter(call => call.name === 'files__spawn'), [{ name: 'files__spawn', error: undefined }]);
});

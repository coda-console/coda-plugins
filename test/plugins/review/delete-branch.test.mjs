import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../../../plugins/review/scripts/', import.meta.url));
const head = 'a'.repeat(40), next = 'b'.repeat(40);

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'review-delete-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), summary = join(root, 'summary'), output = join(root, 'output');
  const state = join(root, 'pr.json'), calls = join(root, 'gh.log'), refs = join(root, 'refs.json');
  mkdirSync(bin);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, URL: 'https://github.com/owner/repo/pull/5', HEAD: head, RUNNER_TEMP: root,
    GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
  // A company GitHub where only gh is signed in and Git has SSH alone: Git cannot reach it over HTTPS.
  writeFileSync(join(bin, 'git'), '#!/bin/sh\necho "fatal: could not read Username" >&2\nexit 128\n');
  // gh supplies the PR's current state and holds the branches GitHub has, by host/owner/repo. A deletion happens only
  // while the branch is at the commit named (updateRefs beforeOid), as GitHub does it. GH_MOVE: pushed to right before.
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}\nimport { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2), env = process.env;
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, repo: env.GH_REPO }) + '\\n');
const fail = text => { console.error(text); process.exit(1); };
if (env.GH_FAIL) fail(env.GH_FAIL);
const refs = JSON.parse(readFileSync(${JSON.stringify(refs)}, 'utf8')), host = args[args.indexOf('--hostname') + 1];
const ref = /^repos\\/(.+?)\\/git\\/ref\\/heads\\/(.+)$/.exec(args[3] ?? '');
if (args[1] === 'graphql') {
  const field = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
  const branches = refs[host + '/' + field('repo').slice(2)], branch = field('name').replace('refs/heads/', '');
  if (field('query').startsWith('query')) {
    if (env.GH_REF_FAIL) fail(env.GH_REF_FAIL);
    if (env.GH_UNSEEN === 'error') fail("gh: Could not resolve to a node with the global id of '" + field('repo') + "'");
    const oid = branches?.[branch];
    console.log(JSON.stringify({ data: { node: env.GH_UNSEEN ? null : { ref: oid ? { target: { oid } } : null } } }));
  } else {
    if (env.GH_MOVE) branches[branch] = env.GH_MOVE;
    if (env.GH_REJECT) fail('gh: ' + env.GH_REJECT);
    const rejected = branches[branch] !== field('before');
    if (!rejected && /^0{40}$/.test(field('after'))) delete branches[branch];
    writeFileSync(${JSON.stringify(refs)}, JSON.stringify(refs));
    if (rejected) fail('gh: Reference cannot be updated');
  }
} else if (ref) {
  // REST answers 404 for a missing branch and for a repository the login cannot see alike.
  const sha = refs[host + '/' + ref[1]]?.[ref[2].split('/').map(decodeURIComponent).join('/')];
  if (env.GH_REF_FAIL) fail(env.GH_REF_FAIL);
  if (env.GH_UNSEEN || !sha) fail('gh: Not Found (HTTP 404)');
  console.log(sha);
} else console.log(args[0] === 'api' ? readFileSync(${JSON.stringify(state)}, 'utf8') : 'merged');\n`);
  chmodSync(join(bin, 'git'), 0o755);
  chmodSync(join(bin, 'gh'), 0o755);
  const pr = { merged: true, head: { sha: head, ref: 'feature', repo: 'owner/repo', id: 'R_owner/repo', main: 'main' }, base: { ref: 'main', repo: 'owner/repo' } };
  const branches = {
    'github.com/owner/repo': { feature: head, main: head },
    'github.com/author/fork': { feature: head, main: head },
  };
  writeFileSync(refs, JSON.stringify(branches));
  const run = (script = 'delete-branch', extra = {}) => {
    writeFileSync(state, JSON.stringify(pr)); writeFileSync(summary, ''); writeFileSync(output, ''); writeFileSync(calls, '');
    const done = spawnSync(process.execPath, [join(scripts, `${script}.mjs`)], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8' });
    return { ...done, summary: readFileSync(summary, 'utf8'), outputs: readFileSync(output, 'utf8'),
      calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) };
  };
  const ref = (branch = 'feature', repo = 'github.com/owner/repo') => JSON.parse(readFileSync(refs, 'utf8'))[repo]?.[branch] ?? '';
  const push = (commit, branch = 'feature', repo = 'github.com/owner/repo') => {
    const now = JSON.parse(readFileSync(refs, 'utf8'));
    (now[repo] ??= {})[branch] = commit;
    writeFileSync(refs, JSON.stringify(now));
  };
  return { root, pr, ref, push, run };
}

test('with only gh signed in, deletes the merged remote branch, and can run again after deletion', t => {
  const c = setup(t);
  const done = c.run();
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.summary, /已删除远程分支 owner\/repo:feature/);
  assert.equal(c.ref(), '');
  assert.equal(c.ref('main'), head);
  const again = c.run();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.summary, /已不存在，无需删除/);
  // A branch name with a slash and characters a URL would read otherwise is that branch.
  c.pr.head.ref = 'fix/100%#1'; c.push(head, 'fix/100%#1');
  assert.match(c.run().summary, /已删除远程分支 owner\/repo:fix\/100%#1/);
  assert.equal(c.ref('fix/100%#1'), '');
});

test('keeps a branch with later work, a default branch, and a merge target', t => {
  const c = setup(t);
  c.push(next);
  assert.match(c.run().summary, /已有其他提交/);
  assert.equal(c.ref(), next);
  c.pr.head.ref = 'main';
  assert.match(c.run().summary, /默认分支或合并目标分支/);
  assert.equal(c.ref('main'), head);
  c.pr.head.ref = 'feature'; c.pr.base.ref = 'feature';
  assert.match(c.run().summary, /默认分支或合并目标分支/);
  assert.equal(c.ref(), next);
});

test('takes the source repository from a fork PR and tolerates a removed source repository', t => {
  const c = setup(t);
  c.pr.head.repo = 'author/fork'; c.pr.head.id = 'R_author/fork';
  const done = c.run();
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.summary, /已删除远程分支 author\/fork:feature/);
  assert.equal(c.ref('feature', 'github.com/author/fork'), '');
  assert.equal(c.ref(), head, 'the same branch name in the base repository is untouched');
  assert.deepEqual(done.calls.slice(1).map(call => call.repo), ['github.com/author/fork', 'github.com/author/fork'], 'Coda\'s gh takes the source owner\'s account');
  c.pr.head.repo = null;
  assert.match(c.run().summary, /源仓库已不存在/);
});

test('does not delete before merge, on a changed PR head, or when GitHub cannot be read', t => {
  const c = setup(t);
  c.pr.merged = false;
  assert.equal(c.run().status, 1);
  assert.equal(c.ref(), head);
  c.pr.merged = true; c.pr.head.sha = next;
  assert.match(c.run().summary, /源提交已变化/);
  assert.equal(c.ref(), head);
  c.pr.head.sha = head;
  const failed = c.run('delete-branch', { GH_FAIL: 'permission denied' });
  assert.equal(failed.status, 1);
  assert.match(failed.summary, /读不到 PR：permission denied/);
  assert.equal(c.ref(), head);
  // Anything but "not found" is not taken for a branch already gone.
  const unread = c.run('delete-branch', { GH_REF_FAIL: 'gh: Forbidden (HTTP 403)' });
  assert.equal(unread.status, 1);
  assert.match(unread.summary, /读不到远程分支 owner\/repo:feature：gh: Forbidden/);
  assert.equal(c.ref(), head);
  // A repository the login cannot see is not a branch already gone.
  for (const unseen of ['error', 'null']) {
    const hidden = c.run('delete-branch', { GH_UNSEEN: unseen });
    assert.equal(hidden.status, 1, unseen);
    assert.match(hidden.summary, /读不到远程分支 owner\/repo:feature/, unseen);
    assert.doesNotMatch(hidden.summary, /已不存在|已删除/, unseen);
    assert.equal(c.ref(), head);
  }
  delete c.pr.head;
  const incomplete = c.run();
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.summary, /读不到 PR 的源分支和提交/);
  assert.equal(c.ref(), head);
});

test('a rejected deletion fails visibly, retaining the branch', t => {
  const c = setup(t);
  const done = c.run('delete-branch', { GH_REJECT: 'branch protection' });
  assert.equal(done.status, 1);
  assert.match(done.summary, /无法删除远程分支[\s\S]*branch protection/);
  assert.equal(c.ref(), head);
});

test('a push after the branch was read cannot have its new commit deleted', t => {
  const c = setup(t);
  const done = c.run('delete-branch', { GH_MOVE: next });
  assert.equal(done.status, 1);
  assert.match(done.summary, /无法删除远程分支/);
  assert.equal(c.ref(), next);
});

test('the approval keeps the selected cleanup for the workflow, and merging deletes nothing before confirmation', t => {
  const c = setup(t);
  // baseOf asks gh for these two fields; the same fixture can supply them alongside the PR fields.
  c.pr.base = 'main'; c.pr.main = 'main';
  for (const options of [{}, { deleteBranch: false }, { deleteBranch: true, notify: true }]) {
    const approved = c.run('approval', { APPROVED: JSON.stringify({ options }) });
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.outputs, new RegExp(`deleteBranch<<EOF_deleteBranch\n${options.deleteBranch === true}\nEOF_deleteBranch`));
    const done = c.run('merge', { WHAT: '合并' });
    assert.equal(done.status, 0, done.stderr);
    assert.equal(c.ref(), head);
    assert.ok(done.calls.some(call => call.args[1] === 'merge'));
    assert.ok(done.calls.every(call => !call.args.includes('--delete-branch')));
  }
});

test('the branch is looked up and removed on the PR\'s own host: the same owner/repo on another host is another repository', t => {
  const c = setup(t);
  for (const host of ['ghe.corp.internal', 'ghe', '10.0.0.8', 'github.com']) {
    c.push(head, 'feature', `${host}/owner/repo`);
    const done = c.run('delete-branch', { URL: `https://${host}/owner/repo/pull/5` });
    assert.equal(done.status, 0, done.stderr);
    assert.equal(c.ref('feature', `${host}/owner/repo`), '');
    assert.equal(done.calls.length, 3, host);
    assert.ok(done.calls.every(call => call.args[call.args.indexOf('--hostname') + 1] === host), host);
    assert.deepEqual(done.calls.slice(1).map(call => call.repo), [`${host}/owner/repo`, `${host}/owner/repo`]);
    if (host !== 'github.com') assert.equal(c.ref(), head, 'github.com\'s owner/repo is untouched');
  }
});

test('nothing is asked or deleted for an address that is not a pull request, or a source repository that is a path', t => {
  const c = setup(t);
  for (const url of ['https://github.com/owner/repo/pull/5/', 'http://github.com/owner/repo/pull/5', 'https://ghe:8443/owner/repo/pull/5',
    'https://github.com/owner/repo/pull/5?x=1', 'https://github.com/owner/repo/pull/0', 'https://github.com/../repo/pull/5']) {
    const done = c.run('delete-branch', { URL: url });
    assert.equal(done.status, 1, url);
    assert.match(done.summary, /不知道要删除哪个 PR/, url);
    assert.deepEqual(done.calls, [], url);
    assert.equal(c.ref(), head);
  }
  for (const repo of ['../repo', 'owner/..', './repo']) {
    c.pr.head.repo = repo;
    const done = c.run();
    assert.equal(done.status, 1, repo);
    assert.match(done.summary, /读不到源仓库或它的默认分支/, repo);
    assert.equal(c.ref(), head);
  }
});

// After GitHub confirms the merge, remove the source branch the user chose to delete. Read the source repository from
// the PR (it may be a fork). All through gh, so the login that merged the PR is enough; the deletion names the exact
// reviewed commit (updateRefs beforeOid), so later pushes cannot be deleted. Nothing local is touched.
import { spawnSync } from 'node:child_process';
import { parsePrUrl, summary } from './step.mjs';

const say = text => { console.log(text); summary(text); };
const reason = done => (done.stderr || done.stdout || done.error?.message || `退出码 ${done.status}`).trim();

try {
  const parsed = parsePrUrl(process.env.URL);
  const head = process.env.HEAD;
  if (!parsed || !/^[0-9a-f]{40,64}$/.test(head ?? '')) throw new Error('不知道要删除哪个 PR 的哪个提交的远程分支');
  const asked = spawnSync('gh', ['api', '--hostname', parsed.host, `repos/${parsed.repo}/pulls/${parsed.number}`, '--jq',
    '{merged, head: {sha: .head.sha, ref: .head.ref, repo: .head.repo.full_name, id: .head.repo.node_id, main: .head.repo.default_branch}, base: {ref: .base.ref, repo: .base.repo.full_name}}'], { encoding: 'utf8' });
  if (asked.status !== 0) throw new Error(`读不到 PR：${reason(asked)}`);
  const pr = JSON.parse(asked.stdout);
  if (pr.merged !== true) throw new Error('PR 尚未合并');
  if (!pr.head?.ref || !/^[0-9a-f]{40,64}$/.test(pr.head.sha ?? '')) throw new Error('读不到 PR 的源分支和提交');
  if (pr.head.repo === null) {
    say('PR 的源仓库已不存在，无需删除远程分支。');
  } else if (pr.head.sha !== head) {
    say('保留远程分支：PR 的源提交已变化，不是这次批准合并的提交。');
  } else if (pr.head.ref === pr.head.main || (pr.head.repo === pr.base?.repo && pr.head.ref === pr.base.ref)) {
    say(`保留远程分支 ${pr.head.repo}:${pr.head.ref}：它是默认分支或合并目标分支。`);
  } else {
    if (!/^[\w.-]+\/[\w.-]+$/.test(pr.head.repo) || pr.head.repo.split('/').some(part => part === '.' || part === '..') || !pr.head.main) throw new Error('读不到源仓库或它的默认分支');
    const branch = `${pr.head.repo}:${pr.head.ref}`;
    // The repository is named by its node id: one the login cannot see is an error, not a missing branch (REST answers 404
    // to both). GH_REPO tells Coda's gh which account to use.
    const graphql = (query, fields) => spawnSync('gh', ['api', 'graphql', '--hostname', parsed.host,
      ...Object.entries({ query, repo: pr.head.id, ...fields }).flatMap(([key, value]) => ['-f', `${key}=${value}`])],
    { encoding: 'utf8', env: { ...process.env, GH_REPO: `${parsed.host}/${pr.head.repo}` } });
    const found = graphql('query($repo: ID!, $name: String!) { node(id: $repo) { ... on Repository { ref(qualifiedName: $name) { target { oid } } } } }',
      { name: `refs/heads/${pr.head.ref}` });
    // Parsed here: gh's --jq prints nothing for any null.
    const node = found.status === 0 ? JSON.parse(found.stdout).data.node : null;
    if (!node) throw new Error(`读不到远程分支 ${branch}：${found.status === 0 ? '看不到源仓库' : reason(found)}`);
    if (!node.ref) {
      say(`远程分支 ${branch} 已不存在，无需删除。`);
    } else if (node.ref.target.oid !== head) {
      say(`保留远程分支 ${branch}：它已有其他提交，不再指向合并时的 ${head.slice(0, 12)}。`);
    } else {
      // All zeroes deletes, and only while the branch is still at beforeOid.
      const deleted = graphql('mutation($repo: ID!, $name: GitRefname!, $before: GitObjectID!, $after: GitObjectID!) { updateRefs(input: { repositoryId: $repo, refUpdates: [{ name: $name, beforeOid: $before, afterOid: $after }] }) { clientMutationId } }',
        { name: `refs/heads/${pr.head.ref}`, before: head, after: '0'.repeat(head.length) });
      if (deleted.status !== 0) throw new Error(`无法删除远程分支 ${branch}：${reason(deleted)}`);
      say(`已删除远程分支 ${branch}（${head.slice(0, 12)}）。本地分支和工作树保留。`);
    }
  }
} catch (error) {
  const text = `删除远程分支未完成：${error.message}`;
  console.error(text); summary(text); process.exitCode = 1;
}

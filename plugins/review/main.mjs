// What the plugin's processes ask Coda through `coda self <name> <json>` (the scripts of .coda/workflows/simple.bpmn), read only:
// they read `coda/workflow-run@2` records, never the database. A record the host does not have is an error, not an answer.
const RUN = 'coda/workflow-run@2', ENDED = ['succeeded', 'failed', 'cancelled'];
let handlers = [];

export async function activate(coda) {
  handlers = [
    // One run: where it is from, which project it is of (null for one of no repository), whether it is this machine's, the commit it ran on and its end outputs.
    coda.self.handle('run', async ({ run } = {}) => {
      const found = typeof run === 'string' && run ? await coda.get({ kind: RUN, id: run }) : null;
      if (!found) throw new Error('运行不存在或宿主暂不可用');
      const { spec, status } = found;
      return { id: found.id, local: found.local, project: spec.project ?? null, plugin: spec.plugin ?? null, workflow: spec.workflow, state: status.state, commit: spec.commit, outputs: status.outputs };
    }),
    // The runs of the project that have not ended and follow this pull request: the workflow `pull-request` of any provider
    // (the plugin's or a project's own of that name), keyed by the address in lower case, whichever session started them.
    coda.self.handle('pull-request-runs', async ({ project, url } = {}) => {
      if (typeof project !== 'string' || !project || typeof url !== 'string' || !url) throw new Error('需要 project 与 url');
      const key = url.toLowerCase();
      return { runs: (await coda.list(RUN, { scope: 'local' }))
        .filter(({ spec, status }) => spec.project === project && spec.workflow === 'pull-request' && spec.key === key && !ENDED.includes(status.state))
        .map(({ id, spec, status }) => ({ id, plugin: spec.plugin ?? null, state: status.state })) };
    }),
  ];
}

export async function deactivate() { for (const handler of handlers) await handler.dispose(); handlers = []; }

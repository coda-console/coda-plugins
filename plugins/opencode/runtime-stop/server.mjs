// Effect-style companion of ../runtime, a package of its own so that failing to load leaves ../runtime alone. A Promise
// plugin's hooks run outside OpenCode's fiber context; an Effect hook runs inside it, where the process-wide job registry
// can be looked up by its service key (setup has no such context). Not a public API, checked with 2.4.3: when it cannot be
// had, nothing is offered here and ../runtime registers its commands as not stoppable.
import { Context, Effect } from 'effect';

export default {
  id: 'coda.background-shell-stop',
  effect: ctx => ctx.tool.hook('execute.before', () => Effect.exit(Effect.gen(function* () {
    // `Effect.exit`: whatever goes wrong in here must not fail the user's tool.
    const job = yield* Effect.serviceOption(Context.Service('@opencode/Job'));
    if (typeof job.value?.cancel !== 'function') return;
    // Read by ../runtime/server.mjs. `cancel` neither checks whose job it is nor fails for one that has ended.
    globalThis[Symbol.for('coda.opencode.job-cancel')] = async id =>
      (await Effect.runPromise(job.value.cancel(id)))?.status === 'cancelled';
  }))),
};

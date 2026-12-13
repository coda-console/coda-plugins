import { randomUUID } from 'node:crypto';
import { openBrowserTasks, interruptions, invalidation } from './browser-tasks.mjs';
import { digest, grantTTL, id, isDigest, shape, site, validScope, validStep } from './task-policy.mjs';
import { WorkbookDelivery } from './workbook-delivery.mjs';
import { accepts } from './results.mjs';

const kind = 'agent-browser/task@1';
const denied = { code: 'DENIED' };
const unavailable = { code: 'UNAVAILABLE' };
const hash = value => 'sha256:' + digest(value);
const maxDeliveries = 16;
const live = ctx => !ctx.signal.aborted && (ctx.deadline === null || Date.now() < ctx.deadline);
const grantHash = (p, scope) => hash({ site: p.site, range: hash({ taskId: p.taskId, thread: p.thread, scope }) });
const pointer = p => ({ taskId: p.taskId, version: p.version, site: p.site, document: p.document, snapshot: p.snapshot });
const step = p => ({ id: p.call, version: p.version, document: p.document, snapshot: p.snapshot, action: p.action });
const fingerprint = p => digest([p.taskId, step(p)]);
const mutations = ['navigate', 'input', 'select', 'click', 'scroll'];

function checkedView(view, scope, action) {
  return shape(view, 'device', 'browser', 'profile', 'page', 'site', 'document', 'snapshot',
    'connected', 'foreground', 'continuous', 'capabilities') &&
    view.device === scope.device && view.browser === scope.browser &&
    [view.connected, view.foreground, view.continuous].every(flag => typeof flag === 'boolean') &&
    Array.isArray(view.capabilities) && view.capabilities.includes(action.kind) && view.capabilities.every(id);
}

const interrupted = (view, scope) => invalidation(view, scope) ?? (!view.continuous ? 'disconnected' : null);
const foreground = (view, scope, action) => checkedView(view, scope, action) && !interrupted(view, scope);

// The host alone constructs caller.execution, checking the original call, ticket and
// instance signature. Recheck its deadline after taking the SQLite write lock as well.
function authenticated(p, ctx) {
  const e = ctx.caller.execution;
  return shape(ctx.caller, 'machine', 'execution') &&
    shape(e, 'purpose', 'thread', 'call', 'source', 'binding', 'scope', 'expiresAt') &&
    live(ctx) && e.thread === p.thread && e.call === p.call && id(e.source) && (!p.source || p.source === e.source) &&
    (e.purpose === 'issue' ? p.ctx && live(p.ctx) : ['receipt', 'read'].includes(e.purpose) && !!p.source) &&
    isDigest(e.binding) && isDigest(e.scope) && Number.isSafeInteger(e.expiresAt) &&
    e.expiresAt > Date.now() && e.expiresAt <= Date.now() + grantTTL &&
    (!p.scope || (e.binding.slice(7) === p.instance && e.scope === grantHash(p, p.scope) && e.expiresAt === p.scope.expiresAt));
}

// Only the native query path supplies execution. It authenticates the entire value, not the
// truth of a DOM observation. Require the bound foreground client to attest each named check.
function verify({ p, ctx, value, reason }, check) {
  const { phase, taskId, version } = check;
  if (phase === 'details' || phase === 'inspect') return p.origin;
  if (phase === 'stop' && !ctx) return { ...p.origin, control: { taskId, reason } };
  const native = authenticated(p, ctx) && ctx.caller.execution.purpose === (phase === 'report' ? 'receipt' : 'issue');
  if (!native) return;
  if (phase === 'request') return { ...p.origin, taskId: p.taskId };
  if (taskId !== p.taskId || version !== p.version || digest(check.scope) !== digest(p.scope)) return;
  if (phase === 'stop') return { ...p.origin, control: { taskId, reason: value.reason } };
  const { view } = value;
  if (!foreground(view, p.scope, p.action)) return;
  const facts = { ...p.origin, ...view, native, instance: p.instance, grant: { taskId, version } };
  if (phase === 'activate') return { ...facts, approval: {
    taskId, version: value.version, instance: p.instance, site: view.site, document: view.document, snapshot: view.snapshot,
  } };
  if (value.fingerprint !== check.fingerprint || value.version !== version) return;
  const locator = { source: p.source, document: p.document, snapshot: p.snapshot,
    ...(p.action.format === 'table' ? { ref: p.action.ref, page: p.action.page } : {}) };
  if (phase === 'report') return { ...facts, locator, reportedFingerprint: value.fingerprint, reportDigest: digest(value),
    receiptAllowed: value.release === 'checked' && accepts(p.action, value.receipt, value.content, p.scope.workbook) };
  const { risk, field, decision } = value;
  return { ...facts, locator, permitted: value.target === 'allowed', ordinaryField: field === 'ordinary',
    risk: risk === 'low' && ['input', 'select', 'click', 'navigate', 'preview'].includes(p.action.kind) ? 'sensitive' : risk,
    canConfirm: ['automatic', 'confirmed'].includes(decision), confirmed: check.confirmationPending && decision === 'confirmed' ? value.fingerprint : null };
}

let close;
export async function activate(coda) {
  const pending = new Map(), deliveries = new Map(), generation = randomUUID();
  function discard(taskId) {
    deliveries.get(taskId)?.close();
    deliveries.delete(taskId);
  }
  function origin(owner, session, taskId) {
    const agent = entry.owner;
    return { self: true, owner, session, agent, lineage: digest([generation, agent, session, taskId]) };
  }
  // Serialize only directory writes. Neither SQLite nor publication waits for the client.
  let writes = Promise.resolve();
  function publish() {
    const put = writes.then(() => coda.put({ kind, key: 'local' }, {
      spec: { title: '浏览器', pending: JSON.stringify(Array.from(pending.values(),
        ({ call, thread }) => ({ call, match: hash([thread, call]) }))) }, status: {},
    }));
    writes = put.catch(() => {});
    return put;
  }
  const entry = await publish();
  const tasks = openBrowserTasks(coda.plugin.state, { verify });
  const local = ctx => ctx.record?.kind === kind && ctx.record.id === entry.id && ctx.caller?.machine === entry.owner;

  async function act(input, ctx) {
    const { caller, id: call } = ctx;
    if (!local(ctx) || !live(ctx) || !shape(caller, 'machine', 'principal', 'parent') ||
        !shape(caller.principal, 'owner', 'subject') || caller.principal.owner !== true ||
        typeof caller.principal.subject !== 'string' || !/^ed25519:[a-f0-9]{64}$/.test(caller.principal.subject) ||
        !shape(caller.parent, 'kind', 'id') || caller.parent.kind !== 'coda/thread@1' || !id(caller.parent.id) || !id(call) || pending.has(call) ||
        typeof input?.site !== 'string' || input.site.length > 256 || site(input.site + '/') !== input.site) return denied;
    const first = shape(input, 'site', 'action');
    if (first ? !shape(input.action, 'kind') || input.action.kind !== 'observe' :
        !shape(input, 'site', 'action', 'taskId', 'version', 'document', 'snapshot') || !id(input.taskId)) return denied;
    const thread = caller.parent.id, taskId = first ? randomUUID() : input.taskId;
    const p = { ...structuredClone(input), origin: origin(digest(caller.principal.subject), thread, taskId),
      thread, taskId, call, ctx, version: first ? 0 : input.version };
    if (!first) {
      const t = tasks.details({ p }, taskId);
      if (t.code) return t;
      if ([...pending.values()].some(other => other.taskId === taskId)) return { code: 'BUSY' };
      if (t.status !== 'active' && !interruptions.includes(t.status)) return { status: t.status };
      if (p.version !== t.version || p.site !== t.view.site || p.document !== t.view.document ||
          p.snapshot !== t.view.snapshot) return { code: 'STALE' };
      if (!validStep(step(p), t.scope) || (t.status !== 'active' && p.action.kind !== 'observe')) return denied;
      if (t.scope.workbook && p.action.format === 'table' && !deliveries.get(taskId)?.allows(p)) return denied;
      Object.assign(p, { scope: t.scope, instance: t.instance, status: t.status });
    }
    const { promise, resolve } = Promise.withResolvers();
    p.finish = answer => {
      if (!pending.delete(call)) return;
      clearTimeout(p.timer);
      ctx.signal.removeEventListener('abort', cancel);
      resolve(answer);
      publish();
    };
    const cancel = () => {
      if (p.scope) {
        const reason = p.issued ? 'disconnected' : 'ended';
        tasks.stop({ p, reason }, taskId, reason);
        discard(taskId);
      }
      p.finish({ status: p.issued && !p.reported ? 'unknown' : ctx.signal.aborted ? 'cancelled' : 'expired' });
    };
    p.arm = () => {
      clearTimeout(p.timer);
      p.timer = setTimeout(cancel, Math.max(0, Math.min(ctx.deadline ?? Infinity, p.scope?.expiresAt ?? Date.now() + grantTTL) - Date.now()));
    };
    pending.set(call, p);
    ctx.signal.addEventListener('abort', cancel, { once: true });
    p.arm();
    publish().catch(() => p.finish(unavailable));
    return promise;
  }

  function exchange(value, ctx) {
    const e = ctx.caller?.execution;
    if (!local(ctx) || !id(e?.call) || !id(e.thread)) return denied;
    const p = pending.get(e.call);
    if (e.purpose !== 'issue') {
      if (p) return e.purpose === 'receipt' && p.issued && authenticated(p, ctx) ? report(p, ctx, value) : denied;
      if (!['receipt', 'read'].includes(e.purpose)) return denied;
      const issued = tasks.locate(e.call);
      if (!issued) return denied;
      issued.thread = e.thread;
      issued.origin = origin(issued.owner, e.thread, issued.taskId);
      if (!authenticated(issued, ctx)) return denied;
      if (e.purpose === 'receipt') return report(issued, ctx, value);
      const t = tasks.details({ p: issued }, issued.taskId);
      if (!issued.reported || t.status !== 'active' || t.version !== issued.version || t.instance !== issued.instance ||
          !t.scope.workbook || !authenticated(issued, ctx)) return denied;
      return deliveries.get(issued.taskId)?.read(e, value) ?? denied;
    }
    if (!p || !authenticated(p, ctx)) return denied;
    const { taskId, thread, call } = p;
    const context = { p, ctx, value };
    if (shape(value, 'op') && ['intent', 'decline'].includes(value.op)) {
      if (!p.scope && e.scope !== hash({ site: p.site, range: hash({ purpose: 'intent', thread, call }) })) return denied;
      if (value.op === 'decline') {
        if (p.scope) return denied;
        p.finish({ status: 'notGranted' });
        return { status: 'declined' };
      }
      p.source = e.source;
      return { status: p.issued ? 'unknown' : p.status ?? 'pending', call, thread, owner: p.ctx.caller.principal.subject, machine: entry.owner,
        taskId, site: p.site, action: p.action, version: p.version, ...(p.version ? { step: step(p), fingerprint: fingerprint(p) } : {}) };
    }
    if (!p.source && value?.op !== 'stop') return denied;
    if (value?.op === 'authorize' || value?.op === 'handback') {
      const start = value.op === 'authorize';
      if ((start ? value.scope : p.scope)?.workbook && deliveries.size >= maxDeliveries) return { code: 'BUSY' };
      if (start) {
        const { scope } = value;
        if (p.scope || !shape(value, 'op', 'version', 'scope', 'view') || !validScope(scope, Date.now()) ||
            value.version !== 1 || !foreground(value.view, scope, p.action) ||
            scope.sites.length !== 1 || scope.sites[0] !== p.site || !scope.actions.includes('observe') ||
            !scope.returns.includes('elements') || e.scope !== grantHash(p, scope) || e.expiresAt !== scope.expiresAt) return denied;
        p.scope = scope;
        p.instance = e.binding.slice(7);
        const requested = tasks.request(context, p.scope);
        if (requested.code) { p.finish(requested); return requested; }
        p.arm();
      } else if (!interruptions.includes(p.status) || !shape(value, 'op', 'version', 'view') ||
          value.version !== p.version + 1 || !foreground(value.view, p.scope, p.action)) return denied;

      const result = tasks.activate(context, taskId);
      if (result.code) {
        if (start) p.finish(result);
        return result;
      }
      discard(taskId);
      if (p.scope.workbook) deliveries.set(taskId, new WorkbookDelivery(p.scope.expiresAt, () => discard(taskId)));
      Object.assign(p, result, { document: value.view.document, snapshot: value.view.snapshot });
      return { ...result, step: step(p), fingerprint: fingerprint(p) };
    }
    if (!p.scope || value?.version !== p.version) return denied;
    function stop(reason) {
      const result = tasks.stop({ p, ctx, value: { reason } }, taskId, reason);
      if (!result.code) {
        discard(taskId);
        p.finish({ ...pointer(p), ...result, ...(p.issued && !p.reported ? { outcome: 'unknown' } : {}) });
      }
      return result;
    }
    if (value.op === 'stop' && shape(value, 'op', 'version', 'reason')) return stop(value.reason);
    if (p.status !== 'active' || value.fingerprint !== fingerprint(p) || !checkedView(value.view, p.scope, p.action)) return denied;
    const reason = interrupted(value.view, p.scope);
    if (value.op === 'claim') {
      if (p.issued || !shape(value, 'op', 'version', 'view', 'fingerprint', 'risk', 'target', 'field', 'decision') ||
          !['low', 'sensitive', 'unknown'].includes(value.risk) || value.target !== 'allowed' ||
          value.field !== (['input', 'select'].includes(p.action.kind) ? 'ordinary' : 'none') ||
          !['automatic', 'confirmed'].includes(value.decision)) return denied;
      if (reason) return stop(reason);
      let result = tasks.prepare(context, taskId, step(p));
      if (result.status === 'unissued') result = tasks.claim(context, taskId, step(p));
      if (result.status === 'issued') {
        p.issued = true;
        return { ...result, source: p.source };
      }
      if (result.code) {
        const { status } = tasks.inspect({ p }, taskId);
        if (status && status !== 'active') {
          discard(taskId);
          p.finish({ ...pointer(p), status });
        }
      }
      return result;
    }
    return denied;
  }

  function report(p, ctx, value) {
    const { taskId, call } = p;
    const { view, receipt, content } = value ?? {};
    if (value?.op !== 'report' || !shape(value, 'op', 'version', 'view', 'fingerprint', 'receipt', 'release',
        ...(content === undefined ? [] : ['content'])) || !foreground(view, p.scope, p.action) ||
        (receipt?.outcome === 'ok' && mutations.includes(p.action.kind) && view.snapshot <= p.snapshot) ||
        (content?.state === 'stale' ? view.snapshot <= p.snapshot :
          content && (view.snapshot !== p.snapshot || view.document !== p.document))) return denied;
    const result = tasks.report({ p, ctx, value }, taskId, call, receipt);
    if (result.code === 'CONFLICT' && p.action.format === 'table') discard(taskId);
    // A retry can acknowledge the same receipt, never advance the export a second time.
    if (result.status !== 'reported' || !p.ctx || p.reported) return result;
    p.reported = true;
    const answer = { ...pointer(p), document: view.document, snapshot: view.snapshot, status: receipt.outcome };
    const deliverable = live(p.ctx) && authenticated(p, ctx);
    if (!deliverable || receipt.outcome === 'failed') {
      discard(taskId);
      p.finish({ ...answer, status: 'failed' });
      return deliverable ? result : denied;
    }
    const delivery = deliveries.get(taskId);
    if (delivery && p.action.kind === 'observe') delivery.observe(view, content);
    if (p.scope.workbook && p.action.format === 'table') {
      if (!delivery || !delivery.append(p, content)) {
        discard(taskId);
        p.finish({ ...answer, status: 'failed' });
      } else if (content.data.page === content.data.pageCount) {
        return complete(p, ctx, delivery, answer);
      } else p.finish({ ...answer, page: content.data.page, pageCount: content.data.pageCount });
    } else p.finish({ ...answer, ...(content ? { result: receipt.result, content } : {}) });
    return result;
  }

  async function complete(p, ctx, delivery, answer) {
    const { taskId } = p;
    let file;
    try { file = await delivery.build(p); } catch { /* never expose writer errors */ }
    if (pending.get(p.call) !== p) return denied;
    const t = tasks.details({ p }, taskId);
    if (!file || deliveries.get(taskId) !== delivery || t.status !== 'active' || t.version !== p.version || t.instance !== p.instance ||
        !live(p.ctx) || !authenticated(p, ctx)) {
      discard(taskId);
      p.finish({ ...answer, status: 'failed' });
      return denied;
    }
    delivery.file = file;
    p.finish({ ...answer, artifact: file.artifact });
    return { status: 'reported' };
  }

  await coda.handle(kind, 'act', act);
  await coda.handle(kind, 'exchange', exchange);
  close = async () => {
    for (const p of pending.values()) p.finish({ status: p.issued && !p.reported ? 'unknown' : 'cancelled' });
    for (const taskId of deliveries.keys()) discard(taskId);
    tasks.close();
    await writes;
  };
}

export async function deactivate() {
  await close?.();
  close = undefined;
}

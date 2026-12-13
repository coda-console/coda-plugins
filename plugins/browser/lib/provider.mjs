import { randomUUID } from 'node:crypto';
import { openBrowserTasks, invalidation } from './browser-tasks.mjs';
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
  const common = ['purpose', 'thread', 'call', 'source', 'expiresAt'];
  if (!shape(ctx.caller, 'machine', 'execution') || !live(ctx) || e.thread !== p.thread || e.call !== p.call ||
      !id(e.source) || (p.source && e.source !== p.source) || !Number.isSafeInteger(e.expiresAt) ||
      e.expiresAt <= Date.now() || e.expiresAt > Date.now() + grantTTL) return false;
  if (e.purpose === 'stop') return shape(e, ...common, 'reason', 'version') && e.version === p.version;
  const activate = e.purpose === 'activate';
  if (!shape(e, ...common, 'binding', 'instance', 'scope', ...(activate ? ['approval'] : [])) ||
      ![e.binding, e.instance, e.scope].every(isDigest)) return false;
  if (activate) {
    const a = e.approval;
    if (!p.scope || !shape(a, 'version', 'site', 'document', 'snapshot') || a.version !== p.version + 1 ||
        a.site !== p.site || !id(a.document) || !Number.isSafeInteger(a.snapshot) || a.snapshot < 1) return false;
  } else if (!['issue', 'receipt', 'read'].includes(e.purpose)) return false;
  if (e.purpose === 'issue' || (activate && !p.version)) {
    if (!p.ctx || !live(p.ctx)) return false;
  } else if (!p.source) return false;
  return !p.scope || (e.instance.slice(7) === p.instance && e.scope === grantHash(p, p.scope) &&
    (activate && p.version ? e.expiresAt <= p.until : e.binding === p.binding && e.expiresAt === p.until));
}

function verify({ p, ctx, value, reason, cancelled, waiting }, check) {
  const { phase, taskId, version } = check;
  if (phase === 'details' || phase === 'inspect') return p.origin;
  if (phase === 'stop' && !ctx) return { ...p.origin, waiting: true, cancelled, control: { ...p.anchor, version: p.version, taskId, reason } };
  const e = ctx.caller.execution;
  if (!authenticated(p, ctx)) return;
  if (phase === 'request' && e.purpose === 'issue') return { ...p.origin, taskId: p.taskId };
  if (taskId !== p.taskId || version !== p.version || digest(check.scope) !== digest(p.scope)) return;
  if (phase === 'stop' && e.purpose === 'stop') return { ...p.origin, waiting, control: { ...e, taskId } };
  const facts = { ...p.origin, native: true, instance: p.instance, binding: e.binding, until: e.expiresAt };
  if (phase === 'activate' && e.purpose === 'activate') {
    const { approval } = e;
    return { ...facts, ...(version ? approval : p.frozen), anchor: p.anchor,
      approval: { ...approval, taskId, instance: p.instance } };
  }
  if (e.purpose !== (phase === 'report' ? 'receipt' : 'issue')) return;
  const { view } = value;
  if (!foreground(view, p.scope, p.action)) return;
  Object.assign(facts, view, { grant: { taskId, version } });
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
  const tasks = openBrowserTasks(coda.plugin.state, { verify });
  let writes = Promise.resolve(), expiry;
  function publish() {
    const controls = tasks.controls(generation);
    clearTimeout(expiry);
    if (controls.length) {
      expiry = setTimeout(publish, Math.min(...controls.map(t => t.until)) - Date.now());
      expiry.unref();
    }
    const spec = { title: '浏览器',
      pending: JSON.stringify(Array.from(pending.values(), ({ call, thread }) => ({ call, match: hash([thread, call]) }))),
      controls: JSON.stringify(controls.map(({ anchor: { call, source, match }, version }) => ({ call, source, match, version }))),
    };
    const put = writes.then(() => coda.put({ kind, key: 'local' }, { spec, status: {} }));
    writes = put.catch(() => {});
    return put;
  }
  const entry = await publish();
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
      if (t.status !== 'active') return { status: t.status };
      const matches = v => p.version === v.version && p.site === v.site && p.document === v.document && p.snapshot === v.snapshot;
      if (t.resume && p.action?.kind !== 'observe') return denied;
      if (t.resume && matches(t.resume)) Object.assign(p, t.view, { version: t.version });
      if (!matches({ ...t.view, version: t.version })) return { code: 'STALE' };
      if (!validStep(step(p), t.scope)) return denied;
      if (t.scope.workbook && p.action.format === 'table' && !deliveries.get(taskId)?.allows(p)) return denied;
      Object.assign(p, { scope: t.scope, instance: t.instance, binding: t.binding, until: t.until, anchor: t.anchor, status: t.status });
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
      if (p.version) {
        const reason = p.issued ? 'disconnected' : 'ended';
        tasks.stop({ p, reason, cancelled: true }, taskId, reason);
        discard(taskId);
      }
      p.finish({ status: p.issued && !p.reported ? 'unknown' : ctx.signal.aborted ? 'cancelled' : 'expired' });
    };
    p.arm = () => {
      clearTimeout(p.timer);
      p.timer = setTimeout(cancel, Math.max(0, Math.min(ctx.deadline ?? Infinity, p.until ?? Date.now() + grantTTL) - Date.now()));
    };
    pending.set(call, p);
    ctx.signal.addEventListener('abort', cancel, { once: true });
    p.arm();
    publish().catch(() => p.finish(unavailable));
    return promise;
  }

  function control(value, ctx) {
    const e = ctx.caller.execution;
    if (!shape(value)) return denied;
    const start = e.purpose === 'activate' && e.approval?.version === 1;
    let p;
    if (start) {
      p = pending.get(e.call);
      if (!p?.frozen) return denied;
    } else {
      const t = tasks.controls(generation).find(t => t.anchor.call === e.call);
      if (!t) return denied;
      p = { taskId: t.id, thread: e.thread, call: e.call, source: t.anchor.source, anchor: t.anchor,
        origin: origin(t.owner, e.thread, t.id), version: t.version, scope: t.scope, site: t.view.site,
        instance: t.instance, until: t.until };
    }
    if (!authenticated(p, ctx)) return denied;
    const { taskId } = p;
    if (e.purpose === 'stop') {
      const waiting = Array.from(pending.values()).find(item => item.taskId === taskId);
      const result = tasks.stop({ p, ctx, waiting: !!waiting }, taskId, e.reason);
      if (result.code) return result;
      discard(taskId);
      if (waiting) finishStopped(waiting, result);
      else publish();
      return result;
    }
    if (p.scope.workbook && deliveries.size >= maxDeliveries) return { code: 'BUSY' };
    const result = tasks.activate({ p, ctx }, taskId);
    if (result.code) return result;
    if (start) {
      Object.assign(p, result, { document: e.approval.document, snapshot: e.approval.snapshot });
      delete p.frozen;
    }
    if (p.scope.workbook) deliveries.set(taskId, new WorkbookDelivery(e.expiresAt, () => discard(taskId)));
    publish();
    return { ...result, source: e.source };
  }

  function finishStopped(p, result) {
    p.finish({ ...pointer(p), ...result, ...(p.issued && !p.reported ? { outcome: 'unknown' } : {}) });
  }

  function exchange(value, ctx) {
    const e = ctx.caller?.execution;
    if (!local(ctx) || !id(e?.call) || !id(e.thread)) return denied;
    if (e.purpose === 'activate' || e.purpose === 'stop') return control(value, ctx);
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
    if (!p.source) return denied;
    if (value?.op === 'freeze') {
      const { scope, view } = value;
      if (p.scope || !shape(value, 'op', 'scope', 'view') || !validScope(scope, Date.now()) ||
          !foreground(view, scope, p.action) || scope.sites.length !== 1 || scope.sites[0] !== p.site ||
          !scope.actions.includes('observe') || !scope.returns.includes('elements') ||
          e.scope !== grantHash(p, scope) || e.expiresAt !== scope.expiresAt) return denied;
      Object.assign(p, { scope: structuredClone(scope), frozen: structuredClone(view), instance: e.instance.slice(7),
        binding: e.binding, until: e.expiresAt, anchor: { generation, call, source: e.source, match: hash([thread, call]) } });
      const requested = tasks.request(context, p.scope);
      if (requested.code) { p.finish(requested); return requested; }
      p.arm();
      return { status: 'pending' };
    }
    if (p.status !== 'active' || value?.op !== 'claim' || p.issued || value.version !== p.version ||
        value.fingerprint !== fingerprint(p) || !checkedView(value.view, p.scope, p.action) ||
        !shape(value, 'op', 'version', 'view', 'fingerprint', 'risk', 'target', 'field', 'decision') ||
        !['low', 'sensitive', 'unknown'].includes(value.risk) || value.target !== 'allowed' ||
        value.field !== (['input', 'select'].includes(p.action.kind) ? 'ordinary' : 'none') ||
        !['automatic', 'confirmed'].includes(value.decision)) return denied;
    const reason = interrupted(value.view, p.scope);
    if (reason) {
      const stopped = tasks.stop({ p, reason }, taskId, reason);
      if (!stopped.code) {
        discard(taskId);
        finishStopped(p, stopped);
      }
      return stopped;
    }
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
    return { status: 'reported', artifact: file.artifact };
  }

  await coda.handle(kind, 'act', act);
  await coda.handle(kind, 'exchange', exchange);
  close = async () => {
    for (const p of pending.values()) p.finish({ status: p.issued && !p.reported ? 'unknown' : 'cancelled' });
    for (const taskId of deliveries.keys()) discard(taskId);
    clearTimeout(expiry);
    tasks.close();
    await writes;
  };
}

export async function deactivate() {
  await close?.();
  close = undefined;
}

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digest, id, isDigest, resultOf, validScope, validStep, validReceipt } from './task-policy.mjs';

const denied = Object.freeze({ code: 'DENIED' });
const conflict = Object.freeze({ code: 'CONFLICT' });
const terminal = ['revoked', 'ended', 'expired'];
export const interruptions = ['paused', 'takenOver', 'profileChanged', 'pageLost', 'background', 'disconnected'];

function source(f) {
  if (f?.self === true && [f.owner, f.session, f.agent, f.lineage].every(id))
    return digest([f.owner, f.session, f.agent, f.lineage]);
}

export function invalidation(f, scope) {
  if (f.connected !== true) return 'disconnected';
  if (f.foreground !== true) return 'background';
  if (f.profile !== scope.profile) return 'profileChanged';
  if (f.page !== scope.page || !scope.sites.includes(f.site) || !id(f.document) ||
      !Number.isSafeInteger(f.snapshot) || f.snapshot < 1) return 'pageLost';
}

function view(f) {
  return { site: f.site, document: f.document, snapshot: f.snapshot };
}

function sameView(t, f) {
  return t.view.site === f.site && t.view.document === f.document && t.view.snapshot === f.snapshot;
}

// Private provider boundary. verify reads live host evidence for this operation under
// the write lock. It must never be supplied by, or delegate to, an operation caller.
export function openBrowserTasks(dir, { verify, now = Date.now }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'browser-tasks.sqlite'));
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  tx(() => {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 3) throw new Error('UNSUPPORTED_VERSION');
    if (!version) db.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE INDEX expiry ON tasks(expires);
      CREATE TABLE actions (
        task TEXT REFERENCES tasks(id) ON DELETE CASCADE, id TEXT, fingerprint TEXT NOT NULL,
        kind TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, confirm INTEGER NOT NULL, receipt TEXT, outcome TEXT,
        PRIMARY KEY(task,id)
      );
    `);
    if (version < 2) db.exec(`
      ALTER TABLE actions ADD COLUMN result TEXT;
      UPDATE actions SET result=CASE kind WHEN 'observe' THEN 'elements' WHEN 'extract' THEN 'text' WHEN 'preview' THEN 'preview' END;
      PRAGMA user_version=2;
    `);
    if (version < 3) db.exec(`
      ALTER TABLE actions ADD COLUMN locator TEXT;
      CREATE UNIQUE INDEX original_call ON actions(id) WHERE locator IS NOT NULL;
      PRAGMA user_version=3;
    `);
  });

  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  function stop(t, status, waiting = true) {
    // A waiting act returns this generation's pointer. Between acts the session
    // still has the previous one, even across several explicit handbacks.
    if (waiting) delete t.resume;
    t.status = status;
    if (t.pending) {
      const cancelled = run("UPDATE actions SET status='cancelled' WHERE task=? AND id=? AND status='unissued'", t.id, t.pending);
      if (cancelled.changes) delete t.pending;
    }
    return { status };
  }

  function operate(context, phase, taskId, input) {
    try {
      return tx(() => {
        const at = now();
        run('DELETE FROM tasks WHERE expires <= ?', at - 86400000);
        if (phase === 'request') {
          if (!validScope(input, at)) return denied;
          input = structuredClone(input);
          const f = verify(context, { phase });
          const origin = source(f);
          if (!origin || (f.taskId !== undefined && !id(f.taskId))) return denied;
          const t = { id: f.taskId ?? randomUUID(), origin, owner: f.owner, scope: input, status: 'pending', version: 0, count: 0,
            until: input.expiresAt, bindings: [] };
          run('INSERT INTO tasks VALUES (?,?,?)', t.id, input.expiresAt, JSON.stringify(t));
          return { taskId: t.id, status: t.status };
        }
        if (!id(taskId)) return denied;
        const row = get('SELECT state FROM tasks WHERE id=?', taskId);
        if (!row) return denied;
        const t = JSON.parse(row.state);
        const result = decide(context, phase, t, input);
        const state = JSON.stringify(t);
        if (state !== row.state) run('UPDATE tasks SET state=? WHERE id=?', state, taskId);
        return result;
      });
    } catch {
      return { code: 'UNAVAILABLE' };
    }
  }

  function decide(context, phase, t, input) {
    const { scope, version } = t;
    const step = phase === 'prepare' || phase === 'claim';
    if (step && !validStep(input, scope)) return denied;
    const actionId = step ? input.id : input?.actionId;
    if ((phase === 'report' || phase === 'inspect') && actionId !== undefined && !id(actionId)) return denied;
    const lookup = () => actionId && get('SELECT * FROM actions WHERE task=? AND id=?', t.id, actionId);
    const row = phase === 'inspect' ? undefined : lookup();
    if (phase === 'report' && (!row || !validReceipt(input.receipt, row.result))) return denied;
    if (step || phase === 'report') input = structuredClone(input);
    const fingerprint = step ? digest([t.id, input]) : row?.fingerprint;
    const f = verify(context, structuredClone({
      phase, taskId: t.id, version, scope, origin: t.origin, actionId, fingerprint, kind: row?.kind,
      confirmationPending: row?.confirm === 1, step: step ? input : undefined, receipt: input?.receipt, reason: phase === 'stop' ? input : undefined,
    }));
    if (!terminal.includes(t.status) && now() >= t.until) stop(t, 'expired');
    if (source(f) !== t.origin) return denied;
    if (phase === 'stop') {
      if (!t.anchor || f.control?.taskId !== t.id || f.control.reason !== input || f.control.version !== version ||
          f.control.call !== t.anchor.call || f.control.source !== t.anchor.source ||
          ![...interruptions, 'revoked', 'ended'].includes(input) || terminal.includes(t.status)) return denied;
      if (interruptions.includes(input) && t.status !== 'active') return denied;
      if (f.cancelled) t.cancelled = true;
      return stop(t, input, f.waiting);
    }
    if (phase === 'details') return { status: t.status, version, scope, instance: t.instance, view: t.view,
      binding: t.bindings.at(-1), until: t.until, anchor: t.anchor, resume: t.resume };
    if (phase === 'inspect') {
      const action = lookup();
      return { status: t.status, version, action: action?.status, outcome: action?.outcome ?? undefined };
    }
    if (terminal.includes(t.status) || f.native !== true || !id(f.instance) || (t.instance && f.instance !== t.instance)) return denied;
    const renewing = phase === 'activate' && version > 0;
    if (!renewing && (f.device !== scope.device || f.browser !== scope.browser)) return denied;
    const invalid = renewing ? !scope.sites.includes(f.site) || !id(f.document) || !Number.isSafeInteger(f.snapshot) : invalidation(f, scope);
    if (phase === 'activate') {
      const approval = f.approval;
      if ((renewing ? !interruptions.includes(t.status) : t.status !== 'pending') || t.cancelled || invalid || !isDigest(f.binding) || t.bindings.includes(f.binding) ||
          !Number.isSafeInteger(f.until) || f.until <= now() || f.until > t.until ||
          !id(f.anchor?.call) || !id(f.anchor.source) || (t.anchor && digest(t.anchor) !== digest(f.anchor)) ||
          approval?.taskId !== t.id || approval.version !== version + 1 ||
          approval.instance !== f.instance || approval.document !== f.document || approval.snapshot !== f.snapshot ||
          approval.site !== f.site || (t.view && f.snapshot <= t.view.snapshot)) return denied;
      if (t.view) t.resume ??= { version, ...t.view };
      t.anchor = f.anchor;
      t.bindings.push(f.binding);
      t.until = f.until;
      t.instance = f.instance;
      t.view = view(f);
      t.status = 'active';
      // Release the previous grant's slot without resolving or replaying its unknown action.
      delete t.pending;
      t.version++;
      return { status: t.status, version: t.version };
    }
    if (f.binding !== t.bindings.at(-1) || f.until !== t.until) return denied;
    if (t.status !== 'active' && !(phase === 'report' && t.status === 'disconnected')) return denied;
    if ((phase === 'report' && row.version !== version) || (step && input.version !== version)) return denied;
    if (invalid || f.grant?.taskId !== t.id || f.grant.version !== version) {
      if (t.status === 'active') stop(t, invalid ?? 'paused');
      return denied;
    }
    if (t.status === 'active' && f.continuous !== true) stop(t, 'disconnected');
    if (phase === 'report') return report(t, f, row, input.receipt);
    if (t.status !== 'active') return denied;
    // The current document may already reflect the outstanding action. Only its
    // verified receipt may advance our view, even if another claim arrives first.
    const pending = t.pending === actionId ? row : t.pending &&
      get('SELECT status FROM actions WHERE task=? AND id=?', t.id, t.pending);
    if (pending?.status !== 'unknown' && !sameView(t, f)) {
      stop(t, 'pageLost');
      return denied;
    }
    if (row && row.fingerprint !== fingerprint) return conflict;
    if (pending && (t.pending !== actionId || pending.status === 'unknown')) return denied;
    return dispatch(t, f, phase, input, row, fingerprint);
  }

  function report(t, f, row, receipt) {
    if (f.receiptAllowed !== true || f.reportedFingerprint !== row.fingerprint ||
        !Array.isArray(f.capabilities) || !f.capabilities.includes(row.kind)) return denied;
    if (row.locator && JSON.parse(row.locator).source !== f.locator.source) return denied;
    const hash = f.reportDigest ?? digest(receipt);
    if (row.status === 'reported') return row.receipt === hash ? { status: 'reported' } : conflict;
    if (row.status !== 'unknown' || (f.snapshot <= t.view.snapshot && !sameView(t, f))) return denied;
    run("UPDATE actions SET status='reported',receipt=?,outcome=? WHERE task=? AND id=?",
      hash, receipt.outcome, t.id, row.id);
    if (t.status === 'disconnected') t.resume ??= { version: t.version, ...t.view };
    else delete t.resume;
    t.view = view(f);
    delete t.pending;
    return { status: 'reported' };
  }

  function dispatch(t, f, phase, input, row, fingerprint) {
    const { id: actionId, action } = input;
    if (input.document !== f.document || input.snapshot !== f.snapshot ||
        !Array.isArray(f.capabilities) || !f.capabilities.includes(action.kind) ||
        f.permitted !== true || !['low', 'sensitive', 'unknown'].includes(f.risk) ||
        (['input', 'select'].includes(action.kind) && f.ordinaryField !== true)) return denied;
    if (phase === 'prepare' && !row) {
      if (t.count >= 128) return denied;
      run("INSERT INTO actions(task,id,fingerprint,kind,version,status,confirm,result) VALUES (?,?,?,?,?,'unissued',?,?)",
        t.id, actionId, fingerprint, action.kind, t.version, Number(f.risk !== 'low'), resultOf(action) ?? null);
      t.count++;
      t.pending = actionId;
    } else if (t.pending !== actionId || row?.status !== 'unissued') return denied;
    if ((row?.confirm || f.risk !== 'low') && f.confirmed !== fingerprint) {
      if (row && !row.confirm) run('UPDATE actions SET confirm=1 WHERE task=? AND id=?', t.id, actionId);
      if (f.canConfirm !== true) return stop(t, 'takenOver');
      return { status: 'needsConfirmation' };
    }
    if (phase === 'prepare') return { status: 'unissued' };
    run("UPDATE actions SET status='unknown',locator=? WHERE task=? AND id=?",
      f.locator ? JSON.stringify(f.locator) : null, t.id, actionId);
    return { status: 'issued', action: Object.freeze({ ...action }) };
  }

  return {
    // Ephemeral directory projection and lookup both come from the original task.
    controls(generation) {
      return db.prepare(`SELECT state FROM tasks WHERE expires > ? AND json_extract(state,'$.anchor.generation') = ?`)
        .all(now(), generation).map(row => JSON.parse(row.state))
        .filter(t => !terminal.includes(t.status) && t.until > now());
    },
    // Reconstruct just enough to validate a late receipt. Neither the original input
    // nor the returned page is retained. The caller must still prove the task origin.
    locate(call) {
      const row = get(`SELECT a.task,a.version,a.kind,a.result,a.locator,a.status,t.state FROM actions a
        JOIN tasks t ON a.task=t.id WHERE a.id=? AND a.locator IS NOT NULL`, call);
      if (!row) return;
      const { owner, scope, instance, bindings, until } = JSON.parse(row.state);
      const { ref, page, ...locator } = JSON.parse(row.locator);
      return { taskId: row.task, version: row.version, owner, scope, instance, binding: bindings?.at(-1), until, call, site: scope.sites[0],
        action: { kind: row.kind, format: row.result, ref, page }, reported: row.status === 'reported', ...locator };
    },
    request: (ctx, scope) => operate(ctx, 'request', null, scope),
    activate: (ctx, task) => operate(ctx, 'activate', task),
    prepare: (ctx, task, step) => operate(ctx, 'prepare', task, step),
    claim: (ctx, task, step) => operate(ctx, 'claim', task, step),
    report: (ctx, task, actionId, receipt) => operate(ctx, 'report', task, { actionId, receipt }),
    stop: (ctx, task, reason) => operate(ctx, 'stop', task, reason),
    details: (ctx, task) => operate(ctx, 'details', task),
    inspect: (ctx, task, actionId) => operate(ctx, 'inspect', task, { actionId }),
    close: () => db.close(),
  };
}

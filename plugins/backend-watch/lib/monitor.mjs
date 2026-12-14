// A reply can repeat ten recent minutes. Use the measurement clock for trends and rolling windows,
// and the observer clock for consecutive probes, recovery and notification cooldown.
export const MINUTE = 60_000;
const WINDOW = 5 * MINUTE, COOLDOWN = 30 * MINUTE, KEEP = 7 * 86400_000;
export function initial(target) {
  return { v: 1, target, state: 'waiting', at: 0, minutes: [], probes: [], incidents: [], versions: [],
    failures: 0, successes: 0, notices: [], sequence: 0 };
}

const revision = s => s === null || typeof s === 'string' && /^[a-f0-9]{7,40}$/.test(s);
const build = s => s === null || typeof s === 'string' && /^\d{14}-[a-f0-9]{7,40}-[a-f0-9]{12}$/.test(s);
const natural = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => Number.isFinite(n) && n >= 0;
const optional = n => n === null || positive(n);
const activity = r => natural(r.jobs) && natural(r.turns) && Array.isArray(r.runs) && r.runs.length <= 4 &&
  r.runs.every(id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id));
const latency = v => v && natural(v.sampled) && (v.sampled ? positive(v.p95Ms) && positive(v.maxMs) : v.p95Ms === null && v.maxMs === null);
const only = names => {
  const keys = new Set(names.split(' '));
  return obj => obj && Object.keys(obj).every(key => keys.has(key));
};
// A remote row is persisted and served again. Reject extra (potentially private) fields, including nested ones.
const minuteKeys = only('from to lateMs missed startedAt revision build startup loopMaxMs loopP99Ms stallCount longestMs cpuPct rssMB heapMB gcCount gcMs jobs turns runs http sessions holds traces');
const holdKeys = only('at ms startup holders jobs turns runs'), traceKeys = only('at frames');
const requestKeys = only('requests rejected failed disconnected sampled p95Ms maxMs');
const sessionKeys = only('opened failed interrupted delayed sampled p95Ms maxMs');
function valid(r, now) {
  return minuteKeys(r) && natural(r.from) && natural(r.to) && r.to > r.from && r.to <= now && natural(r.missed) && natural(r.lateMs) &&
    revision(r.revision) && build(r.build) && natural(r.startedAt) && r.startedAt <= r.to && typeof r.startup === 'boolean' &&
    optional(r.cpuPct) && optional(r.loopP99Ms) && optional(r.loopMaxMs) && [r.rssMB, r.heapMB, r.gcMs].every(positive) &&
    [r.gcCount, r.longestMs, r.stallCount].every(natural) && activity(r) &&
    requestKeys(r.http) && latency(r.http) && [r.http.requests, r.http.rejected, r.http.failed, r.http.disconnected].every(natural) &&
    sessionKeys(r.sessions) && latency(r.sessions) && [r.sessions.opened, r.sessions.failed, r.sessions.interrupted, r.sessions.delayed].every(natural) &&
    Array.isArray(r.holds) && r.holds.length === r.stallCount && r.holds.length <= 64 &&
    r.holds.every(h => holdKeys(h) && natural(h.at) && h.at <= r.to && natural(h.ms) && h.ms >= 1000 && typeof h.startup === 'boolean' && natural(h.holders) && activity(h)) &&
    Array.isArray(r.traces) && r.traces.length <= 6 && r.traces.every(t => traceKeys(t) && natural(t.at) && Array.isArray(t.frames) && t.frames.length <= 4 &&
      t.frames.every(f => typeof f === 'string' && /^[\w.-]{1,80}\.m?js:\d{1,8}:\d{1,8}$/.test(f)));
}

const incomplete = r => r.missed > 0 || r.loopMaxMs === null;
// Compare contiguous deployments. A rollback starts a new period. Don't combine unknown builds across restarts.
function version(state, r) {
  let group = state.versions[0];
  if (!group || group.build !== r.build || group.revision !== r.revision ||
      (!r.build && !r.revision && group.startedAt !== r.startedAt)) {
    group = { from: r.from, revision: r.revision, build: r.build, startedAt: r.startedAt, startup: 0, missing: 0, steady: 0,
      stalls: 0, longestMs: 0, loopMaxMs: null, http: 0, rejected: 0, failed: 0, disconnected: 0, opened: 0, openFailed: 0,
      httpPeakP95: null, openPeakP95: null };
    state.versions.unshift(group);
    state.versions.splice(8);
  }
  if (group.to && r.startedAt === group.startedAt && r.from > group.to)
    group.missing += Math.round((r.from - group.to) / MINUTE);
  group.startedAt = r.startedAt;
  group.to = r.to;
  if (incomplete(r)) { group.missing += 1 + r.missed; return; }
  if (r.startup) { group.startup++; return; }
  group.steady++;
  for (const h of r.holds) if (!h.startup) {
    group.stalls++;
    group.longestMs = Math.max(group.longestMs, h.ms);
  }
  group.http += r.http.requests;
  group.rejected += r.http.rejected;
  group.failed += r.http.failed;
  group.disconnected += r.http.disconnected;
  group.opened += r.sessions.opened;
  group.openFailed += r.sessions.failed;
  for (const [key, n] of [['httpPeakP95', r.http.p95Ms], ['openPeakP95', r.sessions.p95Ms], ['loopMaxMs', r.loopMaxMs]]) {
    if (n !== null) group[key] = Math.max(group[key] ?? 0, n);
  }
}

const open = (state, kind) => state.incidents.find(e => e.kind === kind && !e.recovered);
function notice(state, e, event) {
  e.notified = state.at;
  state.notices.push({ cursor: state.at + '-' + ++state.sequence, event, kind: e.kind, reason: e.reason, at: state.at, ms: e.ms, revision: e.revision });
  state.notices = state.notices.slice(-64);
}
function raise(state, kind, reason, at, row, hold) {
  let e = open(state, kind);
  if (!e) {
    e = { kind, reason, at, revision: row ? row.revision : state.revision ?? null, build: row ? row.build : state.build ?? null,
      ms: hold?.ms ?? null, runs: hold?.runs ?? [], holders: hold?.holders ?? null, frames: [], evidence: [], checks: [] };
    state.incidents.unshift(e);
    notice(state, e, 'opened');
  } else {
    if (kind === 'probe') e.reason = reason;
    if (state.at - e.notified >= COOLDOWN) notice(state, e, 'ongoing');
  }
  e.cleanMs = 0;
}
function resolve(state, e) {
  e.recovered = state.at;
  notice(state, e, 'recovered');
}

function assess(state, r, firstPoll) {
  const previous = state.minutes.at(-1);
  const continuous = previous && r.startedAt === previous.startedAt && previous.to === r.from;
  const known = state.minutes.filter(m => m.startedAt === r.startedAt).flatMap(m => m.holds);
  // Watchdog callbacks can cross the minute boundary. Count actual occurrences, never five fixed buckets.
  for (const h of r.holds.filter(h => !h.startup).sort((a, b) => a.at - b.at)) {
    known.push(h);
    if (firstPoll && h.at + h.ms < state.at - 2 * MINUTE) continue;
    const count = known.filter(p => !p.startup && p.at > h.at - WINDOW && p.at <= h.at).length;
    if (h.ms > 2000 || count >= 3) raise(state, 'stall', h.ms > 2000 ? 'slow' : 'repeated', h.at, r, h);
  }
  const e = open(state, 'stall');
  if (e) {
    if (!continuous || r.startup || r.holds.length || incomplete(r)) e.cleanMs = 0;
    else e.cleanMs += r.to - r.from;
  }
  version(state, r);
  state.minutes.push(r);
  state.minutes = state.minutes.slice(-16);
}

const failures = new Set(['observer', 'connection', 'backend_timeout', 'timeout', 'unavailable', 'denied']);
function receive(state, response, firstPoll) {
  if (response?.state !== 'ok') return failures.has(response?.state) ? response.state : 'unknown';
  const { now, startedAt, minutes } = response;
  if (!natural(now) || !natural(startedAt) || startedAt > now || !revision(response.revision) || !build(response.build) ||
      !Array.isArray(minutes) || minutes.length > 10) return 'unknown';
  if (Math.abs(now - state.at) > MINUTE) return 'clock';
  if (state.startedAt !== startedAt) state.successes = 0;
  state.revision = response.revision;
  state.build = response.build;
  state.startedAt = startedAt;
  const rows = minutes.filter(r => valid(r, now)).sort((a, b) => a.to - b.to);
  for (const r of rows) {
    if (r.to > (state.minutes.at(-1)?.to ?? 0)) assess(state, r, firstPoll);
  }
  const last = rows.at(-1);
  if (rows.length !== minutes.length) return 'missing';
  if (!last || last.startedAt !== startedAt || now - last.to > 90000)
    return now - startedAt < 90000 ? 'startup' : 'missing';
  if (last.revision !== state.revision || last.build !== state.build || incomplete(last)) return 'missing';
  return last.startup ? 'startup' : 'steady';
}

// Apply retention before publishing a restored feed, too. A stopped observer may have been away for days.
export function prune(state, now = state.at) {
  const expired = now - KEEP;
  state.minutes = state.minutes.filter(r => r.to >= now - 16 * MINUTE);
  state.probes = state.probes.filter(p => p.at >= now - 16 * MINUTE).slice(-16);
  state.notices = state.notices.filter(n => n.at >= expired);
  state.incidents = state.incidents.filter(e => !e.recovered || e.recovered >= expired);
  while (state.incidents.length > 16) state.incidents.splice(state.incidents.findLastIndex(e => e.recovered), 1);
  for (const e of state.incidents) {
    if (e.at < expired) { e.runs = []; e.frames = []; }
    e.evidence = e.evidence.filter(r => r.at >= expired).slice(-24);
    e.checks = e.checks.filter(p => p.at >= expired).slice(-24);
  }
}

function sealEvidence(state) {
  for (const e of state.incidents) {
    const near = at => Math.abs(at - e.at) <= WINDOW || e.recovered && Math.abs(at - e.recovered) <= WINDOW;
    for (const r of state.minutes) {
      if (!near(r.to) && !near(r.from) && !(r.from <= e.at && e.at <= r.to)) continue;
      if (e.kind === 'stall' && !e.frames.length) e.frames = r.traces.find(t => Math.abs(t.at - e.at) <= 2)?.frames ?? [];
      if (e.evidence.some(p => p.at === r.to)) continue;
      e.evidence.push({ at: r.to, revision: r.revision, build: r.build, startup: r.startup, cpuPct: r.cpuPct, rssMB: r.rssMB,
        heapMB: r.heapMB, gcMs: r.gcMs, loopMaxMs: r.loopMaxMs, longestMs: r.longestMs, missed: r.missed,
        jobs: r.jobs, runs: r.runs, requests: r.http.requests, rejected: r.http.rejected, failed: r.http.failed,
        disconnected: r.http.disconnected, openMs: r.sessions.p95Ms });
    }
    for (const p of state.probes) if (near(p.at) && p.at > (e.checks.at(-1)?.at ?? 0)) e.checks.push(p);
  }
}

export function observe(state, response, at, elapsed) {
  const firstPoll = !state.at;
  if (!firstPoll && at - state.at > 90000) {
    state.gapAt = at;
    state.failures = state.successes = 0;
  }
  state.at = at;
  const status = receive(state, response, firstPoll);
  state.state = status;
  state.probes.push({ at, status, elapsed });
  if (status === 'steady' || status === 'startup') {
    state.failures = 0;
    if (status === 'startup') state.successes = 0;
    else {
      const fresh = state.minutes.at(-1).to;
      if (fresh > (state.lastHealthy ?? 0)) state.successes++;
      state.lastHealthy = fresh;
      const e = open(state, 'stall');
      if (e && e.cleanMs >= WINDOW) resolve(state, e);
    }
    const e = open(state, 'probe');
    if (e && state.successes >= 2) resolve(state, e);
  } else {
    state.successes = 0;
    state.failures++;
    if (state.failures >= 3 || open(state, 'probe')) raise(state, 'probe', status, at);
  }
  sealEvidence(state);
  prune(state);
  return state;
}

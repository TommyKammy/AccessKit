// I3-02d: the aggregation of the shadow observation (test side, not product code; ADR-054 §4, §5;
// DOC-01 D17; INV-14). The material the PO needs to move a type and action from shadow to dual:
//   §5.1 the differences by kind (the host alone allows, AccessKit alone allows, the fields, error), each
//        resolved or explained;
//   §5.2 for an observation window, per path, the evaluations and the evaluation errors (0), and no
//        failed, pending or missing record — across every instance, its restarts and lost exports.
//
// Each host instance (a process) holds one observer:
//   - `record(entry)` is the sink of pg-shadow.mjs (`recordDifference`). It classifies the entry and
//     adds it to cumulative counts per (mode, path, kind, resource type, action), with a bounded sample
//     of resource IDs since the last export. It keeps no value of a row or a request (INV-14): only
//     those names and IDs. It never throws.
//   - `snapshot()` is exported periodically (and once more with `final: true` at a clean shutdown) to
//     wherever the host collects them (a log, a metrics store). A snapshot carries the instance's ID
//     (new at each start), a sequence number from 0 (the first, exported at start, is all zeros), the
//     instance's clock, the cumulative evaluation counters (pg-shadow.mjs shadowCounts) and the
//     cumulative difference counts. Counters are cumulative so that a lost export loses no count, only
//     the samples of that interval; the sequence shows the loss.
// `summarize(snapshots, { from, to, paths, explanations })` turns the collected snapshots of all
// instances into the window's totals, by the difference between each instance's last snapshot at or
// before `to` and its last at or before `from` (the window's ends are rounded to each instance's
// exports). Anything that makes the totals uncertain is a problem, and the window is not complete:
//   - invalid_snapshot: a snapshot not of this shape (not counted);
//   - conflicting_snapshot: two different snapshots with the same instance and sequence;
//   - clock_order: an instance's clock goes back between sequences;
//   - missing_start: an instance's first collected snapshot is not its start (sequence 0) and none is at
//     or before `from`: its counts before that snapshot are unknown (also when every collected snapshot
//     is after `to`: only sequence 0 shows that it started after the window);
//   - missing_exports: a gap in the sequence within the window (the counts are still exact; the samples
//     of the gap are lost);
//   - not_closed: no snapshot after `to` and the last one is not final: the instance may have stopped
//     (crashed) or not exported yet; its counts after its last export are unknown;
//   - silent: an instance whose last snapshot, not final, is before the window: it may have run in the
//     window without exporting;
//   - counter_reset: a cumulative counter went down within one instance;
//   - pending_records: deliveries still pending at the window's end.
// `gate` is the material of §5.1 and §5.2, not the decision (the PO decides): every required path
// evaluated, no evaluation error, no failed or pending delivery, the window complete, and every
// difference explained. `error`, `plan_mismatch` and `invalid` differences cannot be explained away.
import { randomUUID } from 'node:crypto';

export const PATHS = Object.freeze(['read', 'list', 'update']);
export const KINDS = Object.freeze(['host_only', 'accesskit_only', 'fields', 'error', 'plan_mismatch', 'invalid']);
export const REASONS = Object.freeze(['policy_intent', 'host_defect']);
const UNEXPLAINABLE = new Set(['error', 'plan_mismatch', 'invalid']);
const COUNTERS = Object.freeze(['evaluated', 'evaluationErrors', 'recordFailures']);
const GAUGES = Object.freeze(['pendingRecords']);
const VERSION = 1;
const NAME = /^[!-~]{1,256}$/;
const name = (v) => (typeof v === 'string' && NAME.test(v) ? v : undefined);

/** The kind of a difference record of pg-shadow.mjs. */
export function kindOf(entry) {
  if (entry === null || typeof entry !== 'object') return 'invalid';
  if (entry.plan_mismatch === true) return 'plan_mismatch';
  const { accesskit, host } = entry;
  if (typeof accesskit !== 'string' || !['allow', 'deny', 'error'].includes(host)) return 'invalid';
  if (accesskit === 'error' || host === 'error') return 'error';
  if (accesskit === 'allow' && host === 'allow') return entry.fields !== null && typeof entry.fields === 'object' ? 'fields' : 'invalid';
  if (host === 'allow') return 'host_only';
  if (accesskit === 'allow') return 'accesskit_only';
  return 'invalid';
}

const keyOf = (d) => JSON.stringify([d.mode, d.path, d.kind, d.resourceType, d.action]);
const fromKey = (k) => {
  const [mode, path, kind, resourceType, action] = JSON.parse(k);
  return { mode, path, kind, resourceType, action };
};

/**
 * One instance's observer.
 * @param {{ counts: () => object, instance?: string, now?: () => string, sampleLimit?: number }} o
 *   `counts` the instance's cumulative evaluation counters (pg-shadow.mjs shadowCounts)
 */
export function createObserver({ counts, instance = randomUUID(), now = () => new Date().toISOString(), sampleLimit = 20 }) {
  if (typeof counts !== 'function') throw new TypeError('counts: a function returning the cumulative counters');
  if (name(instance) === undefined) throw new TypeError('instance: an ID');
  if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 1000) throw new TypeError('sampleLimit: 0-1000');
  const totals = new Map();
  const samples = new Map();
  let seq = 0;
  let closed = false;
  return {
    instance,
    record(entry) {
      let d;
      let id;
      try {
        d = {
          mode: name(entry?.mode) ?? 'invalid', path: PATHS.includes(entry?.path) ? entry.path : 'invalid', kind: kindOf(entry),
          resourceType: name(entry?.resourceType) ?? 'invalid', action: name(entry?.action) ?? 'invalid',
        };
        // A record without its names is counted, as `invalid`, under the names it has.
        if (Object.values(d).includes('invalid')) d.kind = 'invalid';
        id = name(entry?.resourceId);
      } catch {
        // The sink never throws, and loses no record: one it cannot read (reading it throws) is counted
        // as `invalid` with no name and no ID, so the window cannot be ready while it is unexplained.
        d = { mode: 'invalid', path: 'invalid', kind: 'invalid', resourceType: 'invalid', action: 'invalid' };
        id = undefined;
      }
      const k = keyOf(d);
      totals.set(k, (totals.get(k) ?? 0) + 1);
      if (id !== undefined) {
        const s = samples.get(k) ?? new Set();
        if (s.size < sampleLimit) s.add(id);
        samples.set(k, s);
      }
    },
    snapshot({ final = false } = {}) {
      if (closed) throw new Error('the observer exported its final snapshot');
      closed = final === true;
      const c = counts();
      const snap = {
        version: VERSION, instance, seq: seq++, at: now(), final: final === true,
        counts: Object.fromEntries(PATHS.map((p) => [p, Object.fromEntries([...COUNTERS, ...GAUGES].map((f) => [f, Number(c?.[p]?.[f] ?? 0)]))])),
        differences: [...totals].map(([k, count]) => ({ ...fromKey(k), count, recentIds: [...(samples.get(k) ?? [])].sort() })),
      };
      samples.clear();
      return snap;
    },
  };
}

const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
function valid(s) {
  if (s === null || typeof s !== 'object' || s.version !== VERSION || name(s.instance) === undefined || !isCount(s.seq)) return false;
  if (typeof s.at !== 'string' || Number.isNaN(Date.parse(s.at)) || typeof s.final !== 'boolean') return false;
  if (s.counts === null || typeof s.counts !== 'object' || !PATHS.every((p) => [...COUNTERS, ...GAUGES].every((f) => isCount(s.counts[p]?.[f])))) return false;
  if (!Array.isArray(s.differences)) return false;
  return s.differences.every((d) => d !== null && typeof d === 'object' && isCount(d.count) && Array.isArray(d.recentIds) && d.recentIds.every((id) => name(id) !== undefined)
    && ['mode', 'path', 'kind', 'resourceType', 'action'].every((f) => name(d[f]) !== undefined) && (KINDS.includes(d.kind)));
}
const zero = () => ({ counts: Object.fromEntries(PATHS.map((p) => [p, Object.fromEntries([...COUNTERS, ...GAUGES].map((f) => [f, 0]))])), differences: [] });
const sameSnapshot = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The window's totals over every instance's snapshots.
 * @param {object[]} snapshots as collected (any order; duplicates of the same export are allowed)
 * @param {{ from: string, to: string, paths?: string[], explanations?: { mode?: string, path: string, kind: string,
 *   resourceType: string, action: string, reason: 'policy_intent' | 'host_defect' }[], sampleLimit?: number }} o
 *   `paths` the paths the type and action are observed on (each must have evaluations)
 */
export function summarize(snapshots, { from, to, paths = PATHS, explanations = [], sampleLimit = 20 }) {
  const f = Date.parse(from);
  const t = Date.parse(to);
  if (Number.isNaN(f) || Number.isNaN(t) || f >= t) throw new TypeError('from, to: a window (from before to)');
  if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => !PATHS.includes(p))) throw new TypeError('paths');
  if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 1000) throw new TypeError('sampleLimit: 0-1000');
  if (!Array.isArray(explanations) || explanations.some((e) => e === null || typeof e !== 'object' || !REASONS.includes(e.reason)
    || !KINDS.includes(e.kind) || !PATHS.includes(e.path) || name(e.resourceType) === undefined || name(e.action) === undefined || (e.mode !== undefined && name(e.mode) === undefined))) {
    throw new TypeError('explanations: { path, kind, resourceType, action, reason: policy_intent | host_defect }');
  }
  const problems = [];
  const problem = (kind, instance, detail) => { if (!problems.some((p) => p.kind === kind && p.instance === instance)) problems.push({ kind, ...(instance === undefined ? {} : { instance }), ...(detail === undefined ? {} : { detail }) }); };
  const byInstance = new Map();
  for (const s of Array.isArray(snapshots) ? snapshots : []) {
    if (!valid(s)) {
      problem('invalid_snapshot', name(s?.instance));
      continue;
    }
    const list = byInstance.get(s.instance) ?? new Map();
    const prior = list.get(s.seq);
    if (prior !== undefined && !sameSnapshot(prior, s)) problem('conflicting_snapshot', s.instance, `seq ${s.seq}`);
    else list.set(s.seq, s);
    byInstance.set(s.instance, list);
  }

  const counts = Object.fromEntries(PATHS.map((p) => [p, Object.fromEntries([...COUNTERS, ...GAUGES].map((k) => [k, 0]))]));
  const differences = new Map();
  const instances = [];
  for (const [instance, bySeq] of [...byInstance].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const list = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    for (let i = 1; i < list.length; i++) if (Date.parse(list[i].at) < Date.parse(list[i - 1].at)) problem('clock_order', instance);
    const at = (s) => Date.parse(s.at);
    const before = list.filter((s) => at(s) <= f);
    const until = list.filter((s) => at(s) <= t);
    const last = list.at(-1);
    if (until.length === 0) {
      // Every collected export is after the window. Only its start (sequence 0) shows that the instance
      // started after the window; otherwise it may have run in the window, with its exports there lost.
      if (list[0].seq !== 0) problem('missing_start', instance);
      continue;
    }
    if (until.length === before.length) {
      // Nothing exported within the window.
      if (at(last) <= f) {
        if (!last.final) problem('silent', instance);
        continue; // stopped before the window (cleanly when final)
      }
    }
    const base = before.at(-1);
    const end = until.at(-1);
    if (base === undefined && list[0].seq !== 0) problem('missing_start', instance);
    if (!end.final && !list.some((s) => at(s) > t)) problem('not_closed', instance);
    const lo = base?.seq ?? list[0].seq;
    const hi = list.find((s) => at(s) > t)?.seq ?? end.seq;
    const seqs = list.map((s) => s.seq).filter((n) => n >= lo && n <= hi);
    if (seqs.length !== hi - lo + 1) problem('missing_exports', instance);
    const b = base ?? zero();
    // Cumulative counters never go down within an instance, between any two of its exports in the window.
    const span = [b, ...list.filter((x) => x.seq > (base?.seq ?? -1) && x.seq <= end.seq)];
    for (let i = 1; i < span.length; i++) {
      for (const p of PATHS) for (const k of COUNTERS) if (span[i].counts[p][k] < span[i - 1].counts[p][k]) problem('counter_reset', instance, `${p}.${k}`);
      const prev = new Map(span[i - 1].differences.map((d) => [keyOf(d), d.count]));
      const next = new Map(span[i].differences.map((d) => [keyOf(d), d.count]));
      for (const [k, n] of prev) if ((next.get(k) ?? 0) < n) problem('counter_reset', instance, fromKey(k).kind);
    }
    for (const p of PATHS) {
      for (const k of COUNTERS) counts[p][k] += Math.max(0, end.counts[p][k] - b.counts[p][k]);
      counts[p].pendingRecords += end.counts[p].pendingRecords;
    }
    const baseCounts = new Map(b.differences.map((d) => [keyOf(d), d.count]));
    for (const d of end.differences) {
      const delta = d.count - (baseCounts.get(keyOf(d)) ?? 0);
      if (delta <= 0) continue;
      const k = keyOf(d);
      const acc = differences.get(k) ?? { ...fromKey(k), count: 0, sampleIds: new Set() };
      acc.count += delta;
      differences.set(k, acc);
    }
    for (const s of list.filter((x) => x.seq > (base?.seq ?? -1) && x.seq <= end.seq)) {
      for (const d of s.differences) {
        const acc = differences.get(keyOf(d));
        if (acc === undefined) continue;
        for (const id of d.recentIds) if (acc.sampleIds.size < sampleLimit) acc.sampleIds.add(id);
      }
    }
    instances.push({ instance, from: base?.seq ?? null, to: end.seq, final: end.final });
  }
  for (const p of PATHS) if (counts[p].pendingRecords > 0) problem('pending_records', undefined, p);

  const explained = (d) => explanations.find((e) => e.path === d.path && e.kind === d.kind && e.resourceType === d.resourceType && e.action === d.action && (e.mode === undefined || e.mode === d.mode));
  const rows = [...differences.values()]
    .sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0))
    .map((d) => {
      const e = UNEXPLAINABLE.has(d.kind) ? undefined : explained(d);
      return { mode: d.mode, path: d.path, kind: d.kind, resourceType: d.resourceType, action: d.action, count: d.count, sampleIds: [...d.sampleIds].sort(), ...(e === undefined ? {} : { reason: e.reason }) };
    });
  const totals = Object.fromEntries(KINDS.map((k) => [k, rows.filter((r) => r.kind === k).reduce((n, r) => n + r.count, 0)]));
  const gate = {
    evaluated: paths.every((p) => counts[p].evaluated > 0),
    noEvaluationErrors: paths.every((p) => counts[p].evaluationErrors === 0),
    noRecordProblems: paths.every((p) => counts[p].recordFailures === 0 && counts[p].pendingRecords === 0),
    complete: problems.length === 0,
    explained: rows.every((r) => r.reason !== undefined),
  };
  gate.ready = Object.values(gate).every((v) => v === true);
  return { window: { from, to }, paths: [...paths], instances, problems, counts, totals, differences: rows, gate };
}

// I3-02d: the aggregation of the shadow observation without a database (part of `pnpm test`;
// observation.mjs; ADR-054 §4, §5; INV-14). The same with the shadow paths on a real PostgreSQL is in
// shadow.pg.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KINDS, PATHS, createObserver, kindOf, summarize } from './observation.mjs';

/** A stand-in for an instance's cumulative counters (pg-shadow.mjs shadowCounts). */
function counters() {
  const c = Object.fromEntries(PATHS.map((p) => [p, { evaluated: 0, evaluationErrors: 0, pendingRecords: 0, recordFailures: 0 }]));
  return { c, counts: () => structuredClone(c) };
}
/** A clock the test moves: minutes after a fixed origin. */
function clock() {
  let m = 0;
  return { set: (n) => { m = n; }, now: () => new Date(Date.UTC(2026, 11, 1, 0, m)).toISOString() };
}
const minute = (n) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
const entry = (over) => ({ path: 'read', mode: 'shadow', resourceType: 'Ticket', resourceId: 't-001', principalId: 'agent-1', action: 'read', ...over });
const HOST_ONLY = entry({ accesskit: 'DENIED_BY_MANDATORY', host: 'allow' });
const AK_ONLY = entry({ accesskit: 'allow', host: 'deny' });
const FIELDS = entry({ accesskit: 'allow', host: 'allow', fields: { accesskitOnly: ['internalNote'], hostOnly: [] } });
const ERROR = entry({ accesskit: 'error', host: 'allow' });

test('kinds: each record of pg-shadow.mjs has exactly one kind; anything else is invalid', () => {
  assert.equal(kindOf(HOST_ONLY), 'host_only');
  assert.equal(kindOf(AK_ONLY), 'accesskit_only');
  assert.equal(kindOf(FIELDS), 'fields');
  assert.equal(kindOf(ERROR), 'error');
  assert.equal(kindOf(entry({ accesskit: 'allow', host: 'error' })), 'error');
  assert.equal(kindOf(entry({ plan_mismatch: true, accesskit: 'allow', planSelects: false })), 'plan_mismatch');
  for (const bad of [null, 'x', {}, entry({ accesskit: 'allow', host: 'allow' }), entry({ accesskit: 'NOT_FOUND', host: 'deny' }), entry({ accesskit: 1, host: 'allow' }), entry({ accesskit: 'allow', host: 'maybe' })]) {
    assert.equal(kindOf(bad), 'invalid', JSON.stringify(bad));
  }
});

test('one instance: the window is the difference of cumulative snapshots; samples are bounded; no value is kept', () => {
  const { c, counts } = counters();
  const k = clock();
  const o = createObserver({ counts, instance: 'i-1', now: k.now, sampleLimit: 2 });
  const s0 = o.snapshot();
  assert.deepEqual([s0.seq, s0.differences, s0.counts.read.evaluated], [0, [], 0]);
  // Before the window: counted, but not in it.
  k.set(5);
  c.read.evaluated = 10;
  o.record(HOST_ONLY);
  const s1 = o.snapshot();
  // In the window.
  k.set(15);
  c.read.evaluated = 25;
  c.list.evaluated = 300;
  c.update.evaluated = 4;
  for (const id of ['t-003', 't-002', 't-001', 't-004']) o.record({ ...HOST_ONLY, resourceId: id, title: 'a value' });
  o.record(FIELDS);
  o.record({ ...AK_ONLY, path: 'update', action: 'update' });
  const s2 = o.snapshot();
  k.set(25);
  const s3 = o.snapshot();
  const r = summarize([s3, s1, s2, s0, s2], { from: minute(10), to: minute(20) });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.counts.read, { evaluated: 15, evaluationErrors: 0, recordFailures: 0, pendingRecords: 0 });
  assert.deepEqual([r.counts.list.evaluated, r.counts.update.evaluated], [300, 4]);
  assert.deepEqual(r.totals, { host_only: 4, accesskit_only: 1, fields: 1, error: 0, plan_mismatch: 0, invalid: 0 });
  const hostOnly = r.differences.find((d) => d.kind === 'host_only');
  assert.deepEqual(hostOnly, { mode: 'shadow', path: 'read', kind: 'host_only', resourceType: 'Ticket', action: 'read', count: 4, sampleIds: ['t-002', 't-003'] }, 'bounded sample, sorted');
  assert.ok(!JSON.stringify(r).includes('a value') && !JSON.stringify([s0, s1, s2, s3]).includes('a value'), 'no value of a request or row');
  assert.ok(!JSON.stringify(r).includes('agent-1'), 'no principal in the aggregate');
  assert.deepEqual(r.instances, [{ instance: 'i-1', from: 1, to: 2, final: false }]);
  // Not explained yet.
  assert.deepEqual(r.gate, { evaluated: true, noEvaluationErrors: true, noRecordProblems: true, complete: true, explained: false, ready: false });
});

test('the gate: ready only with every path evaluated, no error, no record problem, complete, every difference explained', () => {
  const { c, counts } = counters();
  const k = clock();
  const o = createObserver({ counts, instance: 'i-1', now: k.now });
  const s0 = o.snapshot();
  k.set(5);
  c.read.evaluated = 5;
  c.list.evaluated = 50;
  o.record(HOST_ONLY);
  o.record(FIELDS);
  const s1 = o.snapshot({ final: true });
  const explanations = [
    { path: 'read', kind: 'host_only', resourceType: 'Ticket', action: 'read', reason: 'host_defect' },
    { path: 'read', kind: 'fields', resourceType: 'Ticket', action: 'read', reason: 'policy_intent', mode: 'shadow' },
  ];
  const window = { from: minute(0), to: minute(10) };
  const r = summarize([s0, s1], { ...window, paths: ['read', 'list'], explanations });
  assert.equal(r.gate.ready, true, JSON.stringify(r.gate));
  assert.deepEqual(r.differences.map((d) => d.reason), ['policy_intent', 'host_defect']);
  // Each condition alone stops it.
  assert.equal(summarize([s0, s1], { ...window, paths: ['read', 'list', 'update'], explanations }).gate.evaluated, false, 'update was not evaluated');
  assert.equal(summarize([s0, s1], { ...window, paths: ['read', 'list'], explanations: explanations.slice(1) }).gate.explained, false);
  assert.equal(summarize([s0, s1], { ...window, paths: ['read', 'list'], explanations: [{ ...explanations[0], mode: 'dual' }, explanations[1]] }).gate.explained, false, 'an explanation of another mode');
  for (const [field, gate] of [['evaluationErrors', 'noEvaluationErrors'], ['recordFailures', 'noRecordProblems'], ['pendingRecords', 'noRecordProblems']]) {
    const x = counters();
    x.c.read.evaluated = 5;
    x.c.list.evaluated = 50;
    const kk = clock();
    const oo = createObserver({ counts: x.counts, instance: 'i-2', now: kk.now });
    const a = oo.snapshot();
    kk.set(5);
    x.c.read[field] = 1;
    const b = oo.snapshot({ final: true });
    const rr = summarize([a, b], { ...window, paths: ['read'] });
    assert.equal(rr.gate[gate], false, field);
    assert.equal(rr.gate.ready, false, field);
    // Deliveries still pending at the window's end also leave it incomplete.
    if (field === 'pendingRecords') assert.deepEqual(rr.problems, [{ kind: 'pending_records', detail: 'read' }]);
  }
  // error, plan_mismatch and invalid differences cannot be explained.
  for (const [e, kind] of [[ERROR, 'error'], [entry({ path: 'list', plan_mismatch: true, accesskit: 'allow', planSelects: false }), 'plan_mismatch'], [{ path: 'read' }, 'invalid']]) {
    const x = counters();
    x.c.read.evaluated = 5;
    const kk = clock();
    const oo = createObserver({ counts: x.counts, instance: 'i-3', now: kk.now });
    const a = oo.snapshot();
    kk.set(5);
    oo.record(e);
    const b = oo.snapshot({ final: true });
    const d = summarize([a, b], { ...window, paths: ['read'] }).differences;
    assert.equal(d.length, 1);
    const path = d[0].path === 'invalid' ? 'read' : d[0].path;
    const rr = summarize([a, b], { ...window, paths: ['read'], explanations: [{ path, kind, resourceType: d[0].resourceType === 'invalid' ? 'Ticket' : d[0].resourceType, action: d[0].action === 'invalid' ? 'read' : d[0].action, reason: 'policy_intent' }] });
    assert.equal(rr.differences[0].kind, kind);
    assert.equal(rr.gate.explained, false, kind);
  }
  assert.throws(() => summarize([s0, s1], { ...window, explanations: [{ ...explanations[0], reason: 'fine' }] }), TypeError);
  assert.throws(() => summarize([s0, s1], { from: minute(10), to: minute(0) }), TypeError);
  assert.throws(() => summarize([s0, s1], { ...window, paths: ['delete'] }), TypeError);
});

test('instances and restarts: totals add up across instances; a restart is a new instance from 0; a crash without a final export leaves the window incomplete', () => {
  const k = clock();
  const a = counters();
  const b = counters();
  const oa = createObserver({ counts: a.counts, instance: 'i-a', now: k.now });
  const ob = createObserver({ counts: b.counts, instance: 'i-b', now: k.now });
  const snaps = [oa.snapshot(), ob.snapshot()];
  k.set(5);
  a.c.read.evaluated = 7;
  oa.record(HOST_ONLY);
  b.c.read.evaluated = 3;
  ob.record(HOST_ONLY);
  snaps.push(oa.snapshot(), ob.snapshot({ final: true })); // b stops cleanly at minute 5
  // b restarts as a new instance (its counters start again from 0).
  const b2 = counters();
  const ob2 = createObserver({ counts: b2.counts, instance: 'i-b2', now: k.now });
  snaps.push(ob2.snapshot());
  k.set(8);
  b2.c.read.evaluated = 2;
  ob2.record(AK_ONLY);
  snaps.push(ob2.snapshot());
  k.set(12);
  snaps.push(oa.snapshot({ final: true }), ob2.snapshot({ final: true }));
  const r = summarize(snaps, { from: minute(1), to: minute(10) });
  assert.deepEqual(r.problems, []);
  assert.equal(r.counts.read.evaluated, 12);
  assert.deepEqual([r.totals.host_only, r.totals.accesskit_only], [2, 1]);
  assert.deepEqual(r.instances.map((i) => i.instance), ['i-a', 'i-b', 'i-b2']);
  // a crashes after its export at minute 5: no later snapshot, not final.
  const crashed = snaps.filter((s) => !(s.instance === 'i-a' && s.final));
  const rc = summarize(crashed, { from: minute(1), to: minute(10) });
  assert.deepEqual(rc.problems, [{ kind: 'not_closed', instance: 'i-a' }]);
  assert.equal(rc.gate.complete, false);
  // An instance whose last export, not final, is before the window: it may have run in it.
  const rs = summarize(crashed, { from: minute(6), to: minute(20) });
  assert.deepEqual(rs.problems, [{ kind: 'silent', instance: 'i-a' }]);
  // An instance that stopped cleanly before the window is not a problem.
  assert.deepEqual(summarize(snaps.filter((s) => s.instance === 'i-b'), { from: minute(6), to: minute(20) }).problems, []);
  // An instance whose every collected export is after the window: its start (sequence 0) shows it started
  // after the window; without it, it may have run in the window with its exports lost.
  const late = createObserver({ counts: counters().counts, instance: 'i-late', now: k.now });
  k.set(20);
  const lateSnaps = [late.snapshot(), late.snapshot(), late.snapshot()];
  assert.deepEqual(summarize([...snaps, ...lateSnaps], { from: minute(1), to: minute(10) }).problems, []);
  const lateLost = summarize([...snaps, lateSnaps[2]], { from: minute(1), to: minute(10) });
  assert.deepEqual(lateLost.problems, [{ kind: 'missing_start', instance: 'i-late' }]);
  assert.equal(lateLost.gate.ready, false);
});

test('lost and wrong exports: a gap, a missing start, a conflicting duplicate, a clock going back, a counter going down, an invalid snapshot', () => {
  const k = clock();
  const x = counters();
  const o = createObserver({ counts: x.counts, instance: 'i-1', now: k.now, sampleLimit: 5 });
  const s = [o.snapshot()];
  for (let m = 1; m <= 4; m++) {
    k.set(m * 5);
    x.c.read.evaluated += 10;
    o.record({ ...HOST_ONLY, resourceId: `t-00${m}` });
    s.push(o.snapshot());
  }
  s.push(o.snapshot({ final: true }));
  const w = { from: minute(0), to: minute(30) };
  assert.deepEqual(summarize(s, w).problems, []);
  // A lost export (seq 2): the counts stay exact; its samples are lost; the window is not complete.
  const gap = summarize(s.filter((x2) => x2.seq !== 2), w);
  assert.deepEqual(gap.problems, [{ kind: 'missing_exports', instance: 'i-1' }]);
  assert.equal(gap.counts.read.evaluated, 40);
  assert.equal(gap.totals.host_only, 4);
  assert.deepEqual(gap.differences[0].sampleIds, ['t-001', 't-003', 't-004']);
  // The start lost and nothing before the window: the counts before the first export are unknown.
  assert.deepEqual(summarize(s.filter((x2) => x2.seq !== 0), w).problems, [{ kind: 'missing_start', instance: 'i-1' }]);
  // The same export twice is one; two different exports with one sequence are a conflict.
  assert.deepEqual(summarize([...s, s[2]], w).problems, []);
  assert.deepEqual(summarize([...s, { ...s[2], counts: { ...s[2].counts, list: { ...s[2].counts.list, evaluated: 9 } } }], w).problems, [{ kind: 'conflicting_snapshot', instance: 'i-1', detail: 'seq 2' }]);
  // The clock going back between sequences.
  assert.ok(summarize(s.map((x2) => (x2.seq === 3 ? { ...x2, at: minute(1) } : x2)), w).problems.some((p) => p.kind === 'clock_order'));
  // A cumulative counter going down within an instance (not a new instance).
  const reset = s.map((x2) => (x2.seq === 5 ? { ...x2, counts: { ...x2.counts, read: { ...x2.counts.read, evaluated: 1 } } } : x2));
  assert.deepEqual(summarize(reset, w).problems, [{ kind: 'counter_reset', instance: 'i-1', detail: 'read.evaluated' }]);
  // Invalid snapshots are not counted.
  for (const bad of [null, { ...s[1], version: 2 }, { ...s[1], seq: -1 }, { ...s[1], at: 'yesterday' }, { ...s[1], counts: {} },
    { ...s[1], differences: [{ ...s[1].differences[0], kind: 'other' }] }, { ...s[1], differences: [{ ...s[1].differences[0], recentIds: ['bad id'] }] }]) {
    const r = summarize([...s, bad], w);
    assert.ok(r.problems.some((p) => p.kind === 'invalid_snapshot'), JSON.stringify(bad)?.slice(0, 60));
    assert.equal(r.counts.read.evaluated, 40);
  }
  assert.throws(() => o.snapshot(), /final/);
});

test('the window\'s ends are rounded to exports: counts after the last export before the end belong to the next window', () => {
  const k = clock();
  const x = counters();
  const o = createObserver({ counts: x.counts, instance: 'i-1', now: k.now });
  const s = [o.snapshot()];
  k.set(10);
  x.c.read.evaluated = 10;
  s.push(o.snapshot());
  k.set(20);
  x.c.read.evaluated = 30;
  s.push(o.snapshot());
  // [5, 15]: from the export at 0 (last before 5) to the export at 10 (last before 15).
  assert.equal(summarize(s, { from: minute(5), to: minute(15) }).counts.read.evaluated, 10);
  // [15, 25]: from the export at 10 to the export at 20; not closed (no export after 25, not final).
  const r = summarize(s, { from: minute(15), to: minute(25) });
  assert.equal(r.counts.read.evaluated, 20);
  assert.deepEqual(r.problems, [{ kind: 'not_closed', instance: 'i-1' }]);
  // Consecutive windows add up to the whole.
  const whole = summarize([...s, o.snapshot({ final: true })], { from: minute(0), to: minute(30) }).counts.read.evaluated;
  assert.equal(whole, summarize(s, { from: minute(0), to: minute(10) }).counts.read.evaluated + summarize(s, { from: minute(10), to: minute(20) }).counts.read.evaluated);
  assert.ok(KINDS.includes('host_only'));
});

test('the observer as a sink never throws and keeps nothing but names and IDs', () => {
  const { counts } = counters();
  const o = createObserver({ counts, instance: 'i-1' });
  const hostile = { get path() { throw new Error('boom'); } };
  assert.doesNotThrow(() => o.record(hostile));
  o.record({ ...FIELDS, resourceId: 'has space', fields: { accesskitOnly: ['x'], hostOnly: [] }, title: 'secret title', note: 'secret' });
  o.record({ ...HOST_ONLY, mode: 'a\nb' });
  const s = o.snapshot();
  assert.ok(!JSON.stringify(s).includes('secret'));
  // The record that cannot be read is not lost: it is counted as `invalid`, with no name and no ID.
  assert.deepEqual(s.differences.map((d) => [d.mode, d.path, d.kind, d.count, d.recentIds]),
    [['invalid', 'invalid', 'invalid', 1, []], ['shadow', 'read', 'fields', 1, []], ['invalid', 'read', 'invalid', 1, ['t-001']]]);
  // In a window, that record keeps the window from being ready, whatever is explained.
  const k = clock();
  const x = counters();
  const o2 = createObserver({ counts: x.counts, instance: 'i-2', now: k.now });
  const start = o2.snapshot();
  k.set(1);
  x.c.read.evaluated = 2;
  o2.record(hostile);
  o2.record(HOST_ONLY);
  const w = summarize([start, o2.snapshot({ final: true })], { from: minute(0), to: minute(2), paths: ['read'],
    explanations: [{ path: 'read', kind: 'host_only', resourceType: 'Ticket', action: 'read', reason: 'policy_intent' }] });
  assert.deepEqual([w.totals.invalid, w.totals.host_only, w.problems.length], [1, 1, 0]);
  assert.deepEqual([w.gate.explained, w.gate.ready], [false, false]);
  assert.throws(() => createObserver({ counts: undefined }), TypeError);
  assert.throws(() => createObserver({ counts, instance: '' }), TypeError);
});

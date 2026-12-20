import { countLines, manualSites, measureScope } from '../../scripts/d10-scope.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  baselineEvidence, decide, dlpEvidence, equalScopeEvidence, freshnessEvidence, recoveryEvidence, generatedEvidence, missing, patchEvidence, probeEvidence, probeReadP95, requirements, result, reviewEvidence, storedColumnEvidence,
  type Evidence,
} from '../../scripts/week6-decision.js';

const candidate = { source: 'source-A', lock: 'lock-A' };
const timing = (p95Ms: number, runs = 300) => ({ runs, p95Ms, samplesMs: Array<number>(runs).fill(p95Ms) });
const manager = timing(10);
const scenarios = { 'list.manager': manager, 'read.manager': manager, 'patch.manager': manager };
const baseline = {
  suite: 'accesskit-v2-mvp-baseline-casl', candidate, scenarios, config: { warmupRuns: 30, measureRuns: 300 },
};
const samples = {
  livePresidio: true, managerDlpCalls: 0, httpDlpCalls: 28, mcpDlpCalls: 28, shadowExample: true,
  dx: { baselineLoc: 100, v2Loc: 85, manualSecurityCallsInV2: 0 },
  v2Scenarios: {
    ...scenarios, 'patch.manager': timing(15),
    'read.agent.dlp': { runs: 25, p95Ms: 300 }, 'mcp.get_context.detail': { runs: 25, p95Ms: 300 },
  },
};

// Explicit expected decision table. An added prerequisite must also be reviewed here.
const complete: Evidence = {};
for (const name of [
  'frozenInstall', 'boundariesAndTypes', 'unitProperty', 'consumer', 'pg16', 'pgRows', 'pgTx',
  'realPresidio', 'negativeGate', 'propagationGate', 'protocol', 'independentReview',
  'generated2000', 'fixedMatrix', 'admissionAndDlp', 'allRouteFaults', 'freshnessAndConcurrency',
  'propagationExample', 'storedColumnReads', 'patchAndAudit',
  'baseline', 'managerBypass', 'managerLatency', 'probeExecution', 'liveDlpSample', 'fiveRouteSample',
  'threeAlternatingPairs', 'allDlpRoutes', 'outageZeroBytes', 'selectedLoc', 'manualCalls',
  'equalScopeHttp', 'projectAndMcpEffort', 'shadowExample', 'sameStateAndSideEffects',
  'approvedHostObservation', 'auditRecovery',
] as const) complete[name] = { status: 'PASS', reason: 'synthetic' };

test('all prerequisites and G1–G5 must pass together', () => {
  const report = decide(complete);
  assert.equal(report.decision, 'GO');
  assert.equal(report.exitCode, 0);
  assert.equal(report.verdicts.length, 6);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(Object.values(requirements).flat().sort(), Object.keys(complete).sort());
});

test('known failures take priority and missing evidence remains visible', () => {
  for (const check of Object.values(requirements).flat()) {
    const failed = decide({ ...complete, [check]: result(false, 'failure') });
    assert.equal(failed.decision, 'NO-GO');
    assert.equal(failed.exitCode, 1);
    assert.deepEqual(failed.failed, [check]);
    const absent = decide({ ...complete, [check]: undefined });
    assert.equal(absent.decision, 'INCOMPLETE');
    assert.equal(absent.exitCode, 2);
    assert.deepEqual(absent.missing, [check]);
  }
  const both = decide({ ...complete, pgRows: result(false, 'disagreement'), independentReview: missing('pending'),
    approvedHostObservation: undefined, allRouteFaults: result(false, 'mismatch') });
  assert.equal(both.decision, 'NO-GO');
  assert.deepEqual(both.failed, ['pgRows', 'allRouteFaults']);
  assert.deepEqual(both.missing, ['independentReview', 'approvedHostObservation']);
  assert.equal(decide({}).decision, 'INCOMPLETE');
});

test('D04 reference GO does not establish candidate identity, host observation or review', () => {
  const legacy = { decision: 'GO', verdicts: Array(5).fill({ passed: true }), v2Scenarios: samples.v2Scenarios };
  const report = decide({ ...reviewEvidence(legacy, candidate), ...probeEvidence(legacy, { scenarios }, candidate) });
  assert.equal(report.decision, 'INCOMPLETE');
  for (const check of ['independentReview', 'approvedHostObservation', 'baseline', 'pgRows'] as const) {
    assert.ok(report.missing.includes(check));
  }
});

test('missing, malformed or mismatched measurements are not successes', () => {
  for (const data of [undefined, {}, { ...baseline, candidate: { ...candidate, lock: 'other' } },
    { ...baseline, candidate: { ...candidate, source: 'other' } }, { ...baseline, scenarios: {} },
    { ...baseline, scenarios: { ...scenarios, 'list.manager': { runs: 1, p95Ms: 12 } } }]) {
    assert.equal(baselineEvidence(data, candidate).status, 'MISSING');
  }
  for (const sample of [{ ...samples, livePresidio: false }, { ...samples, httpDlpCalls: 0 },
    { ...samples, mcpDlpCalls: 0 }, { ...samples, v2Scenarios: scenarios }]) {
    assert.notEqual(probeEvidence(sample, baseline, candidate).liveDlpSample?.status, 'PASS');
  }
  assert.equal(generatedEvidence({ seed: 42, fixed: 100, generated: { allow: 1, deny: 1997, dlpFailure: 1 } }, 42, 1999).generated2000?.status, 'MISSING');
  const matrix = { seed: 42, fixed: 58, generated: { allow: 1, deny: 1998, dlpFailure: 1 } };
  assert.equal(generatedEvidence(matrix, 42, 2000).generated2000?.status, 'PASS');
  assert.equal(generatedEvidence(matrix, 42, 3000).generated2000?.status, 'MISSING');
  assert.deepEqual(generatedEvidence(matrix, 43, 2000), {});
  assert.equal(baselineEvidence({ ...baseline, collection: 'pending' }, candidate).status, 'MISSING');
  assert.equal(baselineEvidence({ ...baseline, collection: 'failed' }, candidate).status, 'FAIL');
});

test('budgets include the boundary, do not round down, and apply to MCP as well as HTTP', () => {
  const ok = probeEvidence(samples, baseline, candidate);
  assert.equal(ok.managerLatency?.status, 'PASS');
  assert.equal(ok.liveDlpSample?.status, 'PASS');
  assert.equal(ok.selectedLoc?.status, 'PASS');
  const exceeded = { ...samples, managerDlpCalls: 1, v2Scenarios: {
    ...samples.v2Scenarios, 'patch.manager': timing(15.0001),
    'mcp.get_context.detail': { runs: 25, p95Ms: 300.0001 },
  } };
  const checks = probeEvidence(exceeded, { ...baseline, week6BudgetP95Ms: { 'patch.manager': 100 } }, candidate);
  assert.equal(checks.managerLatency?.status, 'FAIL');
  assert.equal(checks.liveDlpSample?.status, 'FAIL');
  assert.equal(checks.managerBypass?.status, 'FAIL');
});

test('review records are version-bound and cannot override executable checks', () => {
  const checks = { pgRows: { status: 'PASS', ref: 'fake' }, independentReview: { status: 'PASS' },
    approvedHostObservation: { status: 'FAIL', ref: 'observation.md' } };
  assert.deepEqual(reviewEvidence({ checks, candidate: { ...candidate, lock: 'other' } }, candidate), {});
  assert.deepEqual(reviewEvidence({ checks, candidate }, candidate), {
    approvedHostObservation: { status: 'FAIL', reason: 'observation.md' },
  });
});

test('a PASS needs a matching artifact, not only a claimed result', () => {
  const sha256 = 'a'.repeat(64);
  const record = { candidate, checks: { independentReview: { status: 'PASS', ref: 'review.md', sha256 } } };
  assert.deepEqual(reviewEvidence(record, candidate), {});
  assert.deepEqual(reviewEvidence(record, candidate, () => 'b'.repeat(64)), {});
  assert.equal(reviewEvidence(record, candidate, () => sha256).independentReview?.status, 'PASS');
});

test('stored column reads require both contracts, every route, row loads and outbox evidence', () => {
  const before = { registered: false, httpList: 5, httpRead: 5, mcpList: 2, mcpRead: 2, loaded: 77, disclosed: 0, audits: 14 };
  const after = { ...before, registered: true, disclosed: 22 };
  for (const incomplete of [undefined, [before], [after, after], [before, null],
    [before, { ...after, mcpRead: 0 }], [{ ...before, loaded: 76 }, after], [before, { ...after, audits: 13 }]]) {
    assert.equal(storedColumnEvidence(incomplete).status, 'MISSING');
  }
  assert.equal(storedColumnEvidence([{ ...before, disclosed: 1 }]).status, 'FAIL');
  assert.equal(storedColumnEvidence([{ ...before, disclosed: 1 }, after]).status, 'FAIL');
  assert.equal(storedColumnEvidence([before, { ...after, disclosed: 0 }]).status, 'FAIL');
  const reads = storedColumnEvidence([before, after]);
  assert.equal(reads.status, 'PASS');
  assert.equal(decide({ ...complete, storedColumnReads: reads, patchAndAudit: undefined }).decision, 'INCOMPLETE');
  const fake = { status: 'PASS', ref: 'record.md', sha256: 'a'.repeat(64) };
  assert.deepEqual(reviewEvidence({ candidate, checks: { storedColumnReads: fake } }, candidate, () => fake.sha256), {});
});

test('D07 live and outage evidence requires all operations and cannot replace the formal pairs', () => {
  const operations = ['httpList', 'httpRead', 'httpPatch', 'mcpList', 'mcpRead'];
  const rows = operations.map((route) => ({ route, success: 25, attempted: 25, warmup: 3, failures: 0,
    calls: 56, analyzer: 56, anonymizer: 56, p95Ms: 300, dlpP95Ms: 200 }));
  const faults = ['unavailable', 'timeout', 'abort', 'invalidJson', 'invalidSpan', 'invalidAnon'].map((mode) => ({
    mode, privilegedSuccess: 3, privilegedCalls: 0, results: operations.map((route) => ({
      route, status: route.startsWith('http') ? 503 : 'mcpError', calls: 1, protectedBytes: 0,
    })),
  }));
  assert.equal(dlpEvidence(rows, faults).fiveRouteSample?.status, 'PASS');
  assert.equal(dlpEvidence(rows, faults).outageZeroBytes?.status, 'PASS');
  assert.equal(dlpEvidence(rows, faults).allDlpRoutes, undefined);
  assert.equal(dlpEvidence(rows.slice(1), faults).fiveRouteSample?.status, 'MISSING');
  assert.equal(dlpEvidence(rows, faults.slice(1)).outageZeroBytes?.status, 'MISSING');
  rows[1]!.analyzer = 0;
  assert.equal(dlpEvidence(rows, faults).fiveRouteSample?.status, 'MISSING');
  rows[2]!.p95Ms = 300.001;
  faults[0]!.results[4]!.protectedBytes = 1;
  assert.equal(dlpEvidence(rows, faults).fiveRouteSample?.status, 'FAIL');
  assert.equal(dlpEvidence(rows, faults).outageZeroBytes?.status, 'FAIL');
});

test('PATCH needs real evidence for both contracts, including the failed deny audit', () => {
  const entry = { name: 'denyAuditFailure', status: 503, decision: null, rejected: 1 };
  assert.equal(patchEvidence(undefined).status, 'MISSING');
  assert.equal(patchEvidence([{ registered: false, outcomes: [entry] }]).status, 'MISSING');
  assert.equal(patchEvidence([{ registered: true, outcomes: [{ ...entry, status: 403 }] }]).status, 'FAIL');
  const fake = { status: 'PASS', ref: 'review.md', sha256: 'a'.repeat(64) };
  assert.deepEqual(reviewEvidence({ candidate, checks: { patchAndAudit: fake } }, candidate, () => fake.sha256), {});
});

test('D09 requires live evidence and keeps observed failures separate from missing records', () => {
  const override = { status: 'PASS', ref: 'record.md', sha256: 'b'.repeat(64) };
  assert.deepEqual(reviewEvidence({ candidate, checks: { freshnessAndConcurrency: override, auditRecovery: override } },
    candidate, () => override.sha256), {});
  assert.equal(freshnessEvidence([], {}).status, 'MISSING');
  const stale = { route: 'httpRead', order: ['dlp'], point: 'dlp', event: 'expire', updated: false,
    committed: false, status: 200, delayMs: 0 };
  assert.equal(freshnessEvidence([{ route: stale.route, cases: [stale] }], {}).status, 'FAIL');
  assert.equal(recoveryEvidence({ final: { pending: 0 } }).status, 'MISSING');
  assert.equal(recoveryEvidence({ final: { pending: 1 } }).status, 'FAIL');
  assert.equal(recoveryEvidence({ final: { pending: 0 }, unique: 3 }).status, 'FAIL');
});

test('D10 requires matching scope, complete samples and strictly less HTTP code', () => {
  assert.equal(countLines('  // x\n  \n* foo\ncode\n'), 1);
  assert.equal(manualSites('routes.ts', "app.patch('/', () => { x.can(); protectText(); sink.record(); })").length, 3);
  const scope = measureScope('.');
  assert.ok(scope);
  const http = ['A', 'D'].flatMap((side) => [
    { side, variant: 'initial', projects: 26, tickets: 0, elapsedMs: 100 },
    { side, variant: 'current', projects: 26, tickets: 15, elapsedMs: 100 },
    { side, variant: 'ticketExtended', projects: 0, tickets: 15, elapsedMs: 100 },
  ]);
  const mcp = ['initial', 'current'].map((variant) => ({ variant, calls: 6, elapsedMs: 50 }));
  scope.A.http = 100;
  scope.D.http = 99;
  scope.D.manual = [];
  assert.equal(equalScopeEvidence(scope, http, mcp).status, 'PASS');
  assert.equal(equalScopeEvidence(scope, http.slice(1), mcp).status, 'MISSING');
  assert.equal(equalScopeEvidence(scope, http, []).status, 'MISSING');
  scope.D.http = 100;
  assert.equal(equalScopeEvidence(scope, http, mcp).status, 'FAIL');
  scope.D.http = 0;
  assert.equal(equalScopeEvidence(scope, http, mcp).status, 'MISSING');
});

test('detail probe reports its own headroom only for comparable samples', () => {
  const sample = (p95Ms: number, runs = 300) => ({ v2Scenarios: { 'read.manager': timing(p95Ms, runs) } });
  assert.deepEqual(probeReadP95(sample(14.25), baseline, candidate), {
    aMs: 10, dMs: 14.25, deltaMs: 4.25, remainingMs: 0.75, level: 'WATCH',
  });
  assert.equal(probeReadP95(sample(15.00001), baseline, candidate)?.level, 'EXCEEDED');
  assert.equal(probeReadP95(sample(14, 299), baseline, candidate), null);
  assert.equal(probeReadP95(sample(14), baseline, { ...candidate, source: 'other' }), null);
});

test('detail probe cross-checks unrounded rank 285 on both arms without sorting the original samples', () => {
  const times = [15.00001, ...Array(15).fill(21), ...Array(284).fill(9)];
  const a = { ...baseline, scenarios: { ...scenarios, 'read.manager': { ...manager, samplesMs: Array(300).fill(10) } } };
  const d = (p95Ms: number, samplesMs: number[]) => ({
    ...samples, v2Scenarios: { ...samples.v2Scenarios, 'read.manager': { runs: 300, p95Ms, samplesMs } },
  });
  assert.equal(probeEvidence(d(15.00001, times), a, candidate).managerLatency?.status, 'FAIL');
  assert.equal(probeReadP95(d(15.00001, times), a, candidate)?.level, 'EXCEEDED');
  assert.equal(times[0], 15.00001);
  assert.equal(probeReadP95(d(15, times), a, candidate), null);
  assert.equal(probeReadP95(d(15.00001, times.slice(1)), a, candidate), null);
  a.scenarios['read.manager'].samplesMs[0] = NaN;
  assert.equal(baselineEvidence(a, candidate).status, 'MISSING');
});

test('both sides need ordered read and PATCH timings, and PATCH p95 must match rank 285', () => {
  for (const key of ['read.manager', 'patch.manager']) {
    for (const invalid of [{ runs: 300, p95Ms: 10 }, timing(10, 299),
      { ...timing(10), p95Ms: 9.999999 }, { ...timing(10), samplesMs: [...Array(299).fill(10), 0] }]) {
      const a = { ...baseline, scenarios: { ...scenarios, [key]: invalid } };
      const d = { ...samples, v2Scenarios: { ...samples.v2Scenarios, [key]: invalid } };
      assert.equal(baselineEvidence(a, candidate).status, 'MISSING');
      assert.equal(probeEvidence(d, baseline, candidate).managerLatency, undefined);
    }
  }
  const times = [15, ...Array(15).fill(20), ...Array(284).fill(9)];
  const d = { ...samples, v2Scenarios: { ...samples.v2Scenarios,
    'patch.manager': { runs: 300, p95Ms: 15, samplesMs: times } } };
  assert.equal(probeEvidence(d, baseline, candidate).managerLatency?.status, 'PASS');
  assert.equal(times[0], 15);
});

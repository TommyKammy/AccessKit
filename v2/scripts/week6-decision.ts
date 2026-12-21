// ADR-001: an observed failure takes precedence, but never suppress the gaps.
export const requirements = {
  common: ['frozenInstall', 'boundariesAndTypes', 'unitProperty', 'consumer', 'pg16', 'pgRows', 'pgTx',
    'realPresidio', 'negativeGate', 'propagationGate', 'protocol', 'independentReview'],
  G1: ['generated2000', 'fixedMatrix', 'admissionAndDlp', 'allRouteFaults', 'freshnessAndConcurrency'],
  G2: ['propagationExample', 'storedColumnReads', 'patchAndAudit'],
  G3: ['baseline', 'managerBypass', 'managerLatency', 'probeExecution', 'liveDlpSample', 'fiveRouteSample', 'threeAlternatingPairs', 'allDlpRoutes', 'outageZeroBytes'],
  G4: ['selectedLoc', 'manualCalls', 'equalScopeHttp', 'projectAndMcpEffort'],
  G5: ['shadowExample', 'sameStateAndSideEffects', 'approvedHostObservation', 'auditRecovery'],
} as const;

export type Check = (typeof requirements)[keyof typeof requirements][number];
export type Decision = 'GO' | 'NO-GO' | 'INCOMPLETE';
type Finding = { status: 'PASS' | 'FAIL' | 'MISSING'; reason: string };
export type Evidence = Partial<Record<Check, Finding>>;
export const missing = (reason: string): Finding => ({ status: 'MISSING', reason });
export const result = (pass: boolean, reason: string): Finding => ({ status: pass ? 'PASS' : 'FAIL', reason });

function decision(failed: string[], gaps: string[]): Decision {
  return failed.length ? 'NO-GO' : gaps.length ? 'INCOMPLETE' : 'GO';
}

export function decide(evidence: Evidence) {
  const verdicts = Object.entries(requirements).map(([id, checks]) => {
    const findings = checks.map((check) => {
      const entry = evidence[check];
      if (entry?.status === 'FAIL') return { check, ...result(false, entry.reason || 'Known failure') };
      if (!entry || !entry.reason?.trim() || !['PASS', 'MISSING'].includes(entry.status)) {
        return { check, ...missing('No verified evidence') };
      }
      return { check, ...entry };
    });
    const failed = findings.filter((f) => f.status === 'FAIL').map((f) => f.check);
    const gaps = findings.filter((f) => f.status === 'MISSING').map((f) => f.check);
    return { id, decision: decision(failed, gaps), failed, missing: gaps, findings };
  });
  const failed = verdicts.flatMap((v) => v.failed);
  const gaps = verdicts.flatMap((v) => v.missing);
  const overall = decision(failed, gaps);
  return { decision: overall, exitCode: overall === 'GO' ? 0 : overall === 'NO-GO' ? 1 : 2,
    failed, missing: gaps, verdicts };
}

export interface Candidate {
  source: string;
  lock: string;
}

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sameCandidate(input: unknown, candidate: Candidate): boolean {
  return object(input) && input.source === candidate.source && input.lock === candidate.lock;
}

// Only subsequent acceptance records can fill these slots. They cannot replace
// automated results. References identify artifacts for the independent reviewer.
export const reviewChecks = [
  'independentReview',
  'projectAndMcpEffort', 'approvedHostObservation',
] as const satisfies readonly Check[];

export function reviewEvidence(
  input: unknown,
  candidate: Candidate,
  artifactHash: (file: string) => string | undefined = () => undefined,
): Evidence {
  const evidence: Evidence = {};
  if (!object(input) || !sameCandidate(input.candidate, candidate) || !object(input.checks)) return evidence;
  for (const name of reviewChecks) {
    const check = input.checks[name];
    if (!object(check)) continue;
    const ref = typeof check.ref === 'string' ? check.ref.trim() : '';
    const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(md|json)$/.test(ref);
    if (check.status === 'FAIL') evidence[name] = result(false, validName ? ref : 'Recorded failure');
    else if (check.status === 'PASS' && validName && typeof check.sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(check.sha256) && artifactHash(ref) === check.sha256) {
      evidence[name] = result(true, ref + ' sha256=' + check.sha256);
    }
  }
  return evidence;
}

export function baselineEvidence(data: unknown, candidate: Candidate): Finding {
  if (!object(data) || data.suite !== 'accesskit-v2-mvp-baseline-casl' ||
      !sameCandidate(data.candidate, candidate)) return missing('Missing or unmatched baseline');
  if (data.collection === 'failed') return result(false, 'Baseline measurement failed');
  if (data.collection !== undefined || !object(data.config) ||
      data.config.warmupRuns !== 30 || data.config.measureRuns !== 300 || !object(data.scenarios)) {
    return missing('Missing, unmatched or nonstandard baseline');
  }
  for (const key of ['list.manager', 'read.manager', 'patch.manager']) {
    if (latency(data.scenarios, key, 300) === undefined) return missing('Insufficient baseline for ' + key);
  }
  return result(true, 'Matching baseline, 3 x 300');
}

export function generatedEvidence(value: unknown, seed: number, runs: number): Evidence {
  if (!object(value) || value.seed !== seed || !object(value.generated)) return {};
  const { allow, deny, dlpFailure } = value.generated;
  if (![allow, deny, dlpFailure, value.fixed].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) return {};
  const count = Number(allow) + Number(deny) + Number(dlpFailure);
  return {
    generated2000: count === runs && count >= 2000 && Number(allow) > 0 && Number(deny) > 0 && Number(dlpFailure) > 0
      ? result(true, 'Compared ' + count + ' generated cases') : missing('Insufficient generated cases or outcomes'),
    fixedMatrix: Number(value.fixed) >= 58 ? result(true, 'Compared ' + value.fixed + ' fixed cases') : missing('Incomplete fixed matrix'),
  };
}

// D06 fixes seven subjects, each reading a page of ten and a single detail.
// The extra field is visible only to the two privileged direct HTTP managers.
export function storedColumnEvidence(samples: unknown): Finding {
  if (!Array.isArray(samples)) return missing('Both read contracts required');
  // A recorded disclosure before registration is a failure even if the second run is absent.
  if (samples.some((row: unknown) => object(row) && row.registered === false &&
      typeof row.disclosed === 'number' && row.disclosed > 0)) return result(false, 'Unregistered field disclosed');
  if (samples.length !== 2) return missing('Both read contracts required');
  for (const registered of [false, true]) {
    const row = samples.find((s: unknown) => object(s) && s.registered === registered);
    if (!object(row) || row.httpList !== 5 || row.httpRead !== 5 || row.mcpList !== 2 ||
        row.mcpRead !== 2 || row.loaded !== 77 || row.audits !== 14 || typeof row.disclosed !== 'number') {
      return missing('Incomplete stored column comparison');
    }
    if (row.disclosed !== (registered ? 22 : 0)) return result(false, 'Unexpected disclosure count');
  }
  return result(true, 'Both contracts, 28 reads, 154 loaded rows and 28 outbox events matched');
}

function latency(scenarios: unknown, key: string, runs: number): number | undefined {
  if (!object(scenarios)) return;
  const sample = scenarios[key];
  if (!object(sample) || sample.runs !== runs || typeof sample.p95Ms !== 'number' ||
      !Number.isFinite(sample.p95Ms) || sample.p95Ms <= 0) return;
  // Candidate matching excludes older summary-only reports from this gate.
  if (key === 'read.manager' || key === 'patch.manager') {
    const times = sample.samplesMs;
    if (!Array.isArray(times) || times.length !== runs || !times.every(positive)) return;
    const observed = times.toSorted((a, b) => a - b)[Math.ceil(0.95 * runs) - 1];
    if (sample.p95Ms !== observed) return;
  }
  return sample.p95Ms;
}

export const managerBudgetMs = 5;

// The final millisecond is an advisory band, not a second acceptance threshold.
export function readP95(aMs: number, dMs: number) {
  const deltaMs = dMs - aMs;
  const remainingMs = managerBudgetMs - deltaMs;
  const level = remainingMs < 0 ? 'EXCEEDED' : remainingMs <= 1 ? 'WATCH' : 'OK';
  return { aMs, dMs, deltaMs, remainingMs, level };
}

export function logReadP95(label: string, read: ReturnType<typeof readP95>) {
  const message = '[httpRead p95] ' + label + ' ' + JSON.stringify(read);
  if (read.level === 'OK') console.log(message);
  else console.warn(message);
}

export function probeReadP95(sample: unknown, baseline: unknown, candidate: Candidate) {
  if (!object(sample) || !object(baseline) || baselineEvidence(baseline, candidate).status !== 'PASS') return null;
  const a = latency(baseline.scenarios, 'read.manager', 300);
  const d = latency(sample.v2Scenarios, 'read.manager', 300);
  return a !== undefined && d !== undefined ? readP95(a, d) : null;
}

// These are mandatory smoke checks. One pair cannot satisfy the formal D03 comparison.
export function probeEvidence(sample: unknown, baseline: unknown, candidate: Candidate): Evidence {
  const checks: Evidence = { baseline: baselineEvidence(baseline, candidate) };
  if (!object(sample)) return checks;
  if (typeof sample.managerDlpCalls === 'number') {
    checks.managerBypass = result(sample.managerDlpCalls === 0, 'Manager DLP calls: ' + sample.managerDlpCalls);
  }
  if (checks.baseline?.status === 'PASS' && object(baseline)) {
    const deltas: number[] = [];
    for (const key of ['list.manager', 'read.manager', 'patch.manager']) {
      const a = latency(baseline.scenarios, key, 300);
      const d = latency(sample.v2Scenarios, key, 300);
      if (a !== undefined && d !== undefined) deltas.push(d - a);
    }
    if (deltas.length === 3 || deltas.some((ms) => ms > managerBudgetMs)) {
      checks.managerLatency = result(deltas.every((ms) => ms <= managerBudgetMs), 'List/read/patch p95 deltas (ms): ' + deltas.join(', '));
    }
  }
  if (sample.livePresidio === true) {
    const http = latency(sample.v2Scenarios, 'read.agent.dlp', 25);
    const mcp = latency(sample.v2Scenarios, 'mcp.get_context.detail', 25);
    if (http !== undefined && mcp !== undefined && typeof sample.httpDlpCalls === 'number' &&
        typeof sample.mcpDlpCalls === 'number' && sample.httpDlpCalls >= 28 && sample.mcpDlpCalls >= 28) {
      checks.liveDlpSample = result(http <= 300 && mcp <= 300, 'HTTP/MCP DLP p95 (ms): ' + http + ', ' + mcp);
    } else if ((http ?? 0) > 300 || (mcp ?? 0) > 300) {
      checks.liveDlpSample = result(false, 'DLP budget exceeded with incomplete measurements');
    }
  }
  if (object(sample.dx)) {
    const { baselineLoc, v2Loc, manualSecurityCallsInV2 } = sample.dx;
    if (typeof baselineLoc === 'number' && baselineLoc > 0 && typeof v2Loc === 'number' && v2Loc > 0) {
      checks.selectedLoc = result(v2Loc / baselineLoc <= 0.85, 'Selected lines D/A: ' + v2Loc + '/' + baselineLoc);
    }
    if (typeof manualSecurityCallsInV2 === 'number') {
      checks.manualCalls = result(manualSecurityCallsInV2 === 0, 'Manual calls: ' + manualSecurityCallsInV2);
    }
  }
  if (typeof sample.shadowExample === 'boolean') checks.shadowExample = result(sample.shadowExample, 'Reference shadow example');
  return checks;
}

// A single five-route live sample does not establish the three formal D03 pairs.
export function dlpEvidence(samples: unknown, outages: unknown): Evidence {
  const routes = ['httpList', 'httpRead', 'httpPatch', 'mcpList', 'mcpRead'];
  const modes = ['unavailable', 'timeout', 'abort', 'invalidJson', 'invalidSpan', 'invalidAnon'];
  const rows = Array.isArray(samples) ? samples.filter(object) : [];
  const errors = Array.isArray(outages) ? outages.filter(object) : [];
  const exceeded = rows.some((r) => positive(r.failures) || (positive(r.p95Ms) && r.p95Ms > 300));
  const measured = rows.length === routes.length && routes.every((route) => rows.some((r) =>
    r.route === route && r.attempted === 25 && r.success === 25 && r.warmup === 3 && r.failures === 0 &&
    positive(r.calls) && Number.isSafeInteger(r.calls) && r.calls >= 28 && r.analyzer === r.calls &&
    positive(r.anonymizer) && Number.isSafeInteger(r.anonymizer) && r.anonymizer >= 28 &&
    positive(r.p95Ms) && positive(r.dlpP95Ms)));
  const unsafe = errors.some((e) => positive(e.privilegedCalls) || (Array.isArray(e.results) &&
    e.results.some((r: unknown) => object(r) && (positive(r.protectedBytes) || r.status === 200))));
  const covered = errors.length === modes.length && modes.every((mode) => {
    const event = errors.find((e) => e.mode === mode);
    const results = event?.results;
    return event?.privilegedCalls === 0 && event.privilegedSuccess === 3 &&
      Array.isArray(results) && results.length === 5 && routes.every((route) =>
        results.some((r: unknown) => object(r) && r.route === route && r.protectedBytes === 0 &&
          positive(r.calls) && r.status === (route.startsWith('mcp') ? 'mcpError' : 503)));
  });
  return {
    fiveRouteSample: exceeded ? result(false, 'Live route failure or p95 over 300 ms')
      : measured ? result(true, 'Five real routes, 25 measurements each') : missing('Insufficient real route evidence'),
    outageZeroBytes: unsafe ? result(false, 'Outage response or privileged bypass mismatch')
      : covered ? result(true, '30 refusals with zero protected bytes, 18 privileged controls') : missing('Incomplete outage evidence'),
  };
}

// Expected transport results for the same fourteen requests, before and after registration.
const patchStatuses: Record<string, [number, number]> = {
  direct: [200, 200], assigned: [200, 200], delegated: [200, 200],
  classified: [400, 200], maskedWriter: [400, 200], mixedAgent: [400, 403], mixedDelegate: [400, 403],
  denyBeforeConflict: [403, 403], conflict: [409, 409], otherTenant: [404, 404], postReadDenied: [403, 403],
  dlpFailure: [503, 503], allowAuditFailure: [503, 503], denyAuditFailure: [503, 503],
};

export function patchEvidence(input: unknown): Finding {
  const incomplete = missing('Both PATCH contracts, transaction observations and live DLP required');
  if (!Array.isArray(input)) return incomplete;
  let gap = input.length !== 2;
  for (const registered of [false, true]) {
    const sample = input.find((s: unknown) => object(s) && s.registered === registered);
    if (!object(sample) || !Array.isArray(sample.outcomes)) {
      gap = true;
      continue;
    }
    if (sample.outcomes.length !== Object.keys(patchStatuses).length) gap = true;
    for (const [name, statuses] of Object.entries(patchStatuses)) {
      const row = sample.outcomes.find((r: unknown) => object(r) && r.name === name);
      if (!object(row) || typeof row.status !== 'number' || !('decision' in row)) {
        gap = true;
        continue;
      }
      const status = statuses[registered ? 1 : 0];
      const decision = status === 200 ? 'allow' : status === 403 && name !== 'postReadDenied' ? 'deny' : null;
      if (row.status !== status || row.decision !== decision) return result(false, 'PATCH outcome mismatch: ' + name);
      const applied = status === 200 || ['postReadDenied', 'dlpFailure', 'allowAuditFailure'].includes(name);
      const live = status === 200 && ['assigned', 'delegated', 'maskedWriter'].includes(name);
      if (row.loaded !== Number(status !== 400 && status !== 404) || row.applied !== Number(applied) ||
          row.staged !== Number(decision !== null) || row.rejected !== Number(name.endsWith('AuditFailure')) ||
          row.live !== (live ? 2 : 0) || row.calls !== (live || name === 'dlpFailure' ? 2 : 0)) gap = true;
    }
  }
  return gap ? incomplete : result(true, '28 PATCH requests, 8 allow and 4 deny commits, 12 rollbacks, 4 schema refusals');
}

export function freshnessEvidence(routes: unknown, snapshots: unknown): Finding {
  const gap = missing('Five routes, expiry boundaries, page and comment changes required');
  if (!Array.isArray(routes)) return gap;
  const names = ['httpList', 'httpRead', 'httpPatch', 'mcpList', 'mcpRead'];
  let incomplete = routes.length !== names.length;
  for (const route of names) {
    const mcp = route.startsWith('mcp');
    const cases = routes.find((r) => object(r) && r.route === route)?.cases;
    const expected = ['parent.principal', 'dlp.expire', 'staged.policy', 'staged.deadline', 'checked.token',
      'checked.offline', 'committed.principal', 'committed.expire',
      ...(mcp ? ['dlp.actor', 'checked.delegation'] : ['checked.abort'])];
    if (!Array.isArray(cases)) {
      incomplete = true;
      continue;
    }
    if (cases.length !== expected.length) incomplete = true;
    for (const c of cases) {
      if (!object(c) || c.route !== route || typeof c.event !== 'string' || typeof c.point !== 'string' ||
          !Array.isArray(c.order) || !c.order.includes(c.point) ||
          !expected.includes(c.point + '.' + c.event) || !('status' in c) || !('committed' in c) ||
          !('updated' in c) || typeof c.delayMs !== 'number') {
        incomplete = true;
        continue;
      }
      const committed = c.point === 'committed';
      const unavailable = ['offline', 'deadline', 'abort'].includes(c.event);
      const status = mcp ? 'mcpError' : unavailable ? 503 : c.event === 'expire' ? 401 : 403;
      if (c.delayMs !== 0 || c.status !== status || c.committed !== committed ||
          c.updated !== (committed && route === 'httpPatch')) return result(false, 'Stale decision or commit mismatch');
      expected.splice(expected.indexOf(c.point + '.' + c.event), 1);
    }
    if (expected.length) incomplete = true;
  }
  if (!object(snapshots) || !Array.isArray(snapshots.data) || !Array.isArray(snapshots.offsets)) return gap;
  const data = snapshots.data;
  const required = ['httpRead.reassign.loaded', 'httpList.order.staged', 'mcpRead.internal.dlp',
    'mcpList.delete.staged', 'httpRead.body.staged', 'httpPatch.internal.staged',
    'httpPatch.body.committed', 'httpList.insert.parent'];
  if (data.some((r) => object(r) && typeof r.committed === 'boolean' && r.committed !== (r.point === 'committed'))) {
    return result(false, 'Snapshot commit mismatch');
  }
  const offsets = snapshots.offsets;
  for (const r of offsets) {
    if (object(r) && typeof r.offset === 'number' && typeof r.status === 'number' && r.status !== (r.offset < 0 ? 200 : 401)) {
      return result(false, 'Expiry boundary mismatch');
    }
  }
  if (incomplete || snapshots.normal !== 5 || snapshots.nextPages !== 2 || offsets.length !== 3 ||
      ![-1, 0, 1].every((offset) => offsets.some((r) => object(r) && r.offset === offset && typeof r.status === 'number')) ||
      data.length !== required.length || !required.every((key) => data.some((r) => object(r) &&
        typeof r.committed === 'boolean' && key === r.route + '.' + r.mutation + '.' + r.point))) return gap;
  return result(true, '47 in-flight authority cases, 3 expiry boundaries and 8 data changes');
}

export function recoveryEvidence(input: unknown): Finding {
  const gap = missing('Both decisions and full recovery history required');
  if (!object(input) || !object(input.final)) return gap;
  if ((typeof input.final.pending === 'number' && input.final.pending !== 0) ||
      (typeof input.unique === 'number' && input.unique !== 2)) return result(false, 'Unreconciled delivery');
  if (input.unique !== 2 || input.final.pending !== 0 || input.final.oldestSeconds !== null ||
      !object(input.initial) || input.initial.pending !== 2 || !Array.isArray(input.samples) ||
      input.samples.length !== 2) return gap;
  for (const [i, decision] of ['allow', 'deny'].entries()) {
    const s = input.samples[i];
    if (!object(s) || s.decision !== decision || !Array.isArray(s.history) || s.history.length !== 6) return gap;
    if (typeof s.persisted === 'number' && s.persisted !== 1) return result(false, 'Receiver application mismatch');
    if (s.attempts !== 6 || s.failures !== 5 || s.confirmations !== 2 || s.persisted !== 1 || s.duplicates !== 4) return gap;
    for (const [j, mode] of ['offline', 'lost', 'timeout', 'wrongKey', 'afterAck', 'resume'].entries()) {
      const h = s.history[j];
      if (!object(h) || h.mode !== mode || typeof h.pending !== 'number') return gap;
      if (h.pending !== 2 - i - Number(mode === 'resume')) return result(false, 'Premature delivery acknowledgement');
      if (h.pending && !(typeof h.oldestSeconds === 'number' && h.oldestSeconds >= 0)) return gap;
    }
  }
  return result(true, '12 attempts, 8 replays, 2 unique deliveries, zero pending');
}

export function equalScopeEvidence(scope: ReturnType<typeof import('./d10-scope.js').measureScope>,
  http: unknown[], mcp: unknown[]): Finding {
  const gap = missing('Complete implementation inventory and both HTTP and MCP variants required');
  if (!scope || !(scope.A.http > 0 && scope.D.http > 0 && scope.D.mcp > 0)) return gap;
  if (scope.D.manual.length) return result(false, 'Manual security calls in reference handlers');
  if (http.length !== 6 || mcp.length !== 2) return gap;
  for (const variant of ['initial', 'current', 'ticketExtended']) {
    for (const side of ['A', 'D']) {
      if (!http.some((r) => object(r) && r.variant === variant && r.side === side &&
          r.projects === (variant === 'ticketExtended' ? 0 : 26) &&
          r.tickets === (variant === 'initial' ? 0 : 15) && positive(r.elapsedMs))) return gap;
    }
    if (variant !== 'ticketExtended' && !mcp.some((r) =>
      object(r) && r.variant === variant && r.calls === 6 && positive(r.elapsedMs))) return gap;
  }
  return result(scope.D.http < scope.A.http,
    'Matched 82 HTTP cases per side and 12 additional MCP calls, HTTP D/A: ' + scope.D.http + '/' + scope.A.http);
}

// Only complete reference windows can satisfy this check. PO observation stays separate.
export function shadowEvidence(windows: unknown[], injections: unknown[]): Finding {
  const gap = missing('Two complete reference windows and isolated fault controls required');
  const operations = ['httpList', 'httpRead', 'httpPatch', 'mcpList', 'mcpRead'];
  let incomplete = windows.length !== 2;
  for (const boot of [1, 2]) {
    const w = windows.find((r) => object(r) && r.boot === boot);
    if (!object(w) || !Array.isArray(w.coverage) || !object(w.allowed) || !object(w.denied)) {
      incomplete = true;
      continue;
    }
    if (w.coverage.length !== operations.length || !positive(w.analyzer) || !positive(w.replayed)) incomplete = true;
    for (const op of operations) {
      const row = w.coverage.find((r: unknown) => object(r) && r.op === op);
      if (!object(row)) { incomplete = true; continue; }
      const expected = op.endsWith('List') ? 4 : 2;
      for (const key of ['diff', 'error', 'pending', 'missing', 'recordingFailures']) {
        if (positive(row[key])) return result(false, 'Reference comparison or recording failure');
        if (row[key] !== 0) incomplete = true;
      }
      if (row.first !== 0 || row.last !== expected || row.total !== expected || row.match !== expected ||
          w.allowed[op] !== expected - 1 || w.denied[op] !== 1) incomplete = true;
    }
    if ((typeof w.audits === 'number' && w.audits !== 12) || (typeof w.writes === 'number' && w.writes !== 1)) {
      return result(false, 'Reference side-effect counts differ');
    }
    if (w.checked !== 14 || w.audits !== 12 || w.writes !== 1 || w.concurrent !== 2) incomplete = true;
  }
  const faults = injections[0];
  if (incomplete || injections.length !== 1 || !object(faults) || !object(faults.counts)) return gap;
  const row = faults.counts;
  if (faults.served !== 8 || faults.legacyOnly !== 1 || faults.akOnly !== 1 ||
      JSON.stringify(faults.errors) !== '["evaluation","timeout","recording"]' ||
      row.first !== 40 || row.last !== 48 || row.total !== 8 || row.match !== 1 || row.diff !== 2 ||
      row.error !== 2 || row.pending !== 1 || row.missing !== 2 || row.recordingFailures !== 1) return gap;
  return result(true, 'Reference only: 28 comparable requests, 2 boots, 4 concurrent changes, 8 isolated controls');
}
